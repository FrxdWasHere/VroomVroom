/**
 * MinimapRenderer — the small navigation maps: the round heading-up minimap
 * bottom-left, plus the turn and route side previews (same renderer, tighter
 * / wider range, route preview north-up).
 *
 * Forza-minimal on purpose: flat dark disc, quiet grey roads, one accent
 * route line, a destination marker, the player arrow and a north badge.
 * No vision cone, range rings or compass clutter — the route is the loudest
 * thing on the map, everything else recedes.
 *
 * Heading-up by default (direction of travel is always up, the north badge
 * rides the rim); `northUp` keeps north up and rotates the player arrow
 * instead. Square canvases clip to a circle; rectangular previews fill
 * their panel instead of wasting the corners on a disc.
 */

import { METERS_PER_DEGREE_LAT, type GeoPoint } from '../utils/CoordinateConverter';

export interface MinimapRoad {
  a: GeoPoint;
  b: GeoPoint;
}

export interface MinimapData {
  position: GeoPoint;
  /** Heading in radians: 0 = north, +PI/2 = east. */
  heading: number;
  roads: MinimapRoad[];
  /** Remaining-route polyline as [lng, lat] pairs. */
  route: [number, number][];
  /** Index into `route` the vehicle has reached; earlier points are done. */
  routeProgress: number;
  destination: GeoPoint;
  /** Meters from centre to rim. Defaults to 170 (the main minimap). */
  rangeMeters?: number;
  /** North-up overview instead of heading-up (route preview). */
  northUp?: boolean;
}

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

const DEFAULT_RANGE = 170;

/** Sanitize a caller-supplied range so scale can never be 0/negative/NaN. */
export function clampRange(rangeMeters: number | undefined): number {
  if (rangeMeters === undefined || !Number.isFinite(rangeMeters)) return DEFAULT_RANGE;
  return Math.max(40, Math.min(1000, rangeMeters));
}

/**
 * Project an east/north offset (meters from the vehicle) into minimap
 * pixels: forward (direction of travel) is up, right is right.
 */
export function minimapProject(
  east: number,
  north: number,
  heading: number,
  centerX: number,
  centerY: number,
  scale: number,
): [number, number] {
  const sinH = Math.sin(heading);
  const cosH = Math.cos(heading);
  const right = east * cosH - north * sinH;
  const forward = east * sinH + north * cosH;
  return [centerX + right * scale, centerY - forward * scale];
}

/**
 * Whether a segment (east/north meters relative to the vehicle) can touch
 * the square of half-side `margin`. Bounding-box test, so a long road that
 * crosses the whole minimap is kept even with both endpoints far away.
 */
export function segmentNearView(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  margin: number,
): boolean {
  return (
    Math.max(ax, bx) >= -margin &&
    Math.min(ax, bx) <= margin &&
    Math.max(ay, by) >= -margin &&
    Math.min(ay, by) <= margin
  );
}

/** Clamp a projected point onto the rim circle; reports if it was outside. */
export function clampToRim(
  x: number,
  y: number,
  centerX: number,
  centerY: number,
  rimRadius: number,
): { x: number; y: number; clamped: boolean } {
  const dx = x - centerX;
  const dy = y - centerY;
  const distance = Math.hypot(dx, dy);
  if (distance <= rimRadius || distance === 0) return { x, y, clamped: false };
  const scale = rimRadius / distance;
  return { x: centerX + dx * scale, y: centerY + dy * scale, clamped: true };
}

/* ------------------------------------------------------------------ */
/* Renderer                                                            */
/* ------------------------------------------------------------------ */

/** Matches --accent / panel ink in style.css. */
const ACCENT = '#ff2d78';
const PANEL = 'rgba(6, 14, 24, 0.92)';
const ROAD = 'rgba(200, 214, 228, 0.55)';
const ROUTE_CASING = 'rgba(4, 10, 18, 0.85)';

const finitePoint = (p: GeoPoint): boolean =>
  Number.isFinite(p.lat) && Number.isFinite(p.lng);

export class MinimapRenderer {
  private readonly ctx: CanvasRenderingContext2D | null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d');
  }

  render(data: MinimapData): void {
    const ctx = this.ctx;
    if (!ctx) return;
    if (!finitePoint(data.position)) {
      // Clear rather than freezing the last good frame forever.
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      return;
    }

    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    const size = Math.min(width, height);
    if (size <= 0) return;

    // Backing store at device pixels (capped at 2×), resized only on change.
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pixelWidth = Math.round(width * dpr);
    const pixelHeight = Math.round(height * dpr);
    if (this.canvas.width !== pixelWidth || this.canvas.height !== pixelHeight) {
      this.canvas.width = pixelWidth;
      this.canvas.height = pixelHeight;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const centerX = width / 2;
    const centerY = height / 2;
    const radius = size / 2 - 2;
    const round = Math.abs(width - height) <= 2;
    const scale = radius / clampRange(data.rangeMeters);
    const vehicleHeading = Number.isFinite(data.heading) ? data.heading : 0;
    const heading = data.northUp ? 0 : vehicleHeading;

    // Local tangent plane around the vehicle, in meters.
    const metersPerDegreeLng =
      METERS_PER_DEGREE_LAT * Math.cos((data.position.lat * Math.PI) / 180);
    const eastOf = (lng: number) => (lng - data.position.lng) * metersPerDegreeLng;
    const northOf = (lat: number) => (lat - data.position.lat) * METERS_PER_DEGREE_LAT;
    const project = (east: number, north: number): [number, number] =>
      minimapProject(east, north, heading, centerX, centerY, scale);
    // Cull against the longer half-axis so wide previews keep their roads.
    const margin = (Math.max(width, height) / 2 / scale) * 1.15;

    ctx.save();
    ctx.beginPath();
    if (round) ctx.arc(centerX, centerY, radius, 0, Math.PI * 2);
    else ctx.rect(0, 0, width, height);
    ctx.clip();
    ctx.fillStyle = PANEL;
    ctx.fillRect(0, 0, width, height);

    this.drawRoads(ctx, data.roads, eastOf, northOf, project, margin, size);
    this.drawRoute(ctx, data, eastOf, northOf, project, margin, size, centerX, centerY);
    this.drawDestination(ctx, data.destination, eastOf, northOf, project, {
      centerX,
      centerY,
      radius,
      width,
      height,
      round,
      size,
    });
    ctx.restore();

    this.drawNorthBadge(ctx, heading, { centerX, centerY, radius, width, height, round });
    this.drawPlayer(ctx, data.northUp ? vehicleHeading : 0, centerX, centerY, size);
  }

  /** Nearby roads as one quiet grey path, bounding-box culled. */
  private drawRoads(
    ctx: CanvasRenderingContext2D,
    roads: MinimapRoad[],
    eastOf: (lng: number) => number,
    northOf: (lat: number) => number,
    project: (east: number, north: number) => [number, number],
    margin: number,
    size: number,
  ): void {
    ctx.strokeStyle = ROAD;
    ctx.lineWidth = Math.max(2, size * 0.014);
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (const road of roads) {
      if (!finitePoint(road.a) || !finitePoint(road.b)) continue;
      const ax = eastOf(road.a.lng);
      const ay = northOf(road.a.lat);
      const bx = eastOf(road.b.lng);
      const by = northOf(road.b.lat);
      if (!segmentNearView(ax, ay, bx, by, margin)) continue;
      const [x1, y1] = project(ax, ay);
      const [x2, y2] = project(bx, by);
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
    }
    ctx.stroke();
  }

  /**
   * Remaining route: dark casing under the accent line so it stays legible
   * over pale roads. Starts at the player so there is never a gap between
   * arrow and route; off-view stretches are culled per segment, and one
   * bad vertex never blanks the rest of the line.
   */
  private drawRoute(
    ctx: CanvasRenderingContext2D,
    data: MinimapData,
    eastOf: (lng: number) => number,
    northOf: (lat: number) => number,
    project: (east: number, north: number) => [number, number],
    margin: number,
    size: number,
    centerX: number,
    centerY: number,
  ): void {
    const route = data.route;
    if (route.length < 2) return;
    const startIndex = Math.max(
      0,
      Math.min(route.length - 1, Math.floor(data.routeProgress) || 0),
    );

    const trace = () => {
      ctx.beginPath();
      ctx.moveTo(centerX, centerY);
      let penDown = true;
      let prevEast = 0;
      let prevNorth = 0;
      for (let i = startIndex; i < route.length; i++) {
        const east = eastOf(route[i][0]);
        const north = northOf(route[i][1]);
        if (!Number.isFinite(east) || !Number.isFinite(north)) {
          penDown = false;
          continue;
        }
        if (i > startIndex && !segmentNearView(prevEast, prevNorth, east, north, margin)) {
          penDown = false; // wholly off-view: lift the pen, keep the vertex
        } else {
          const [x, y] = project(east, north);
          if (!penDown) {
            // Re-entering the view: restart from the previous vertex so a
            // long segment crossing the map is still drawn.
            const [px, py] = project(prevEast, prevNorth);
            ctx.moveTo(px, py);
          }
          ctx.lineTo(x, y);
          penDown = true;
        }
        prevEast = east;
        prevNorth = north;
      }
    };

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = ROUTE_CASING;
    ctx.lineWidth = Math.max(4.6, size * 0.028);
    trace();
    ctx.stroke();
    ctx.strokeStyle = ACCENT;
    ctx.lineWidth = Math.max(2.6, size * 0.017);
    trace();
    ctx.stroke();
  }

  /**
   * Destination marker, always drawn (even with no route). Beyond range it
   * pins to the edge as a chevron pointing outward, so the driver keeps a
   * bearing to it; in range it is a simple accent dot.
   */
  private drawDestination(
    ctx: CanvasRenderingContext2D,
    destination: GeoPoint,
    eastOf: (lng: number) => number,
    northOf: (lat: number) => number,
    project: (east: number, north: number) => [number, number],
    view: {
      centerX: number;
      centerY: number;
      radius: number;
      width: number;
      height: number;
      round: boolean;
      size: number;
    },
  ): void {
    if (!finitePoint(destination)) return;
    const [rawX, rawY] = project(eastOf(destination.lng), northOf(destination.lat));
    const inset = 13;
    const marker = view.round
      ? clampToRim(rawX, rawY, view.centerX, view.centerY, view.radius - inset)
      : {
          x: Math.min(view.width - inset, Math.max(inset, rawX)),
          y: Math.min(view.height - inset, Math.max(inset, rawY)),
          clamped:
            rawX < inset || rawX > view.width - inset || rawY < inset || rawY > view.height - inset,
        };

    if (marker.clamped) {
      const angle = Math.atan2(marker.y - view.centerY, marker.x - view.centerX);
      ctx.save();
      ctx.translate(marker.x, marker.y);
      ctx.rotate(angle);
      ctx.fillStyle = ACCENT;
      ctx.strokeStyle = PANEL;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(8, 0);
      ctx.lineTo(-5, -6);
      ctx.lineTo(-2, 0);
      ctx.lineTo(-5, 6);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      return;
    }

    ctx.fillStyle = ACCENT;
    ctx.beginPath();
    ctx.arc(marker.x, marker.y, Math.max(3.5, view.size * 0.022), 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = PANEL;
    ctx.beginPath();
    ctx.arc(marker.x, marker.y, Math.max(1.4, view.size * 0.009), 0, Math.PI * 2);
    ctx.fill();
  }

  /** "N" badge riding the rim (round) or tucked in a corner (previews). */
  private drawNorthBadge(
    ctx: CanvasRenderingContext2D,
    heading: number,
    view: {
      centerX: number;
      centerY: number;
      radius: number;
      width: number;
      height: number;
      round: boolean;
    },
  ): void {
    const badgeRadius = 9;
    let x: number;
    let y: number;
    if (view.round) {
      const rim = view.radius - badgeRadius - 3;
      x = view.centerX - Math.sin(heading) * rim;
      y = view.centerY - Math.cos(heading) * rim;
    } else {
      x = view.width - badgeRadius - 5;
      y = badgeRadius + 5;
    }
    ctx.fillStyle = PANEL;
    ctx.strokeStyle = 'rgba(255, 45, 120, 0.45)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(x, y, badgeRadius, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = ACCENT;
    ctx.font = '700 10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', x, y + 0.5);
  }

  /** Player arrow at centre; points up heading-up, rotates when north-up. */
  private drawPlayer(
    ctx: CanvasRenderingContext2D,
    rotation: number,
    centerX: number,
    centerY: number,
    size: number,
  ): void {
    const arrow = size * 0.045;
    ctx.save();
    ctx.translate(centerX, centerY);
    if (rotation !== 0) ctx.rotate(rotation);
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = PANEL;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, -arrow * 1.4);
    ctx.lineTo(arrow, arrow);
    ctx.lineTo(0, arrow * 0.5);
    ctx.lineTo(-arrow, arrow);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}
