/**
 * MinimapRenderer - Compact rotating minimap for the driving HUD.
 * Draws the nearby road network, the remaining route, the destination and the
 * player arrow. The map rotates with the vehicle (direction of travel is
 * always up); the north badge rides the rim to show true north.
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
  route: [number, number][];
  routeProgress: number;
  destination: GeoPoint;
  rangeMeters?: number;
  /** North-up overview instead of heading-up (route preview). */
  northUp?: boolean;
}

const DEFAULT_RANGE = 170;
const ACCENT = '#ff2d78';
const INK = 'rgba(6, 14, 24, 0.92)';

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

export class MinimapRenderer {
  private readonly ctx: CanvasRenderingContext2D | null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d');
  }

  render(data: MinimapData): void {
    const ctx = this.ctx;
    if (!ctx) return;
    if (!Number.isFinite(data.position.lat) || !Number.isFinite(data.position.lng)) {
      // Clear rather than freezing the last good frame forever.
      ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      return;
    }

    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    const size = Math.min(width, height);
    if (size <= 0) return;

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
    const range = clampRange(data.rangeMeters);
    const scale = radius / range;
    const vehicleHeading = Number.isFinite(data.heading) ? data.heading : 0;
    const heading = data.northUp ? 0 : vehicleHeading;
    const sinH = Math.sin(heading);
    const cosH = Math.cos(heading);
    const latScale = METERS_PER_DEGREE_LAT * Math.cos((data.position.lat * Math.PI) / 180);
    const toEast = (lng: number) => (lng - data.position.lng) * latScale;
    const toNorth = (lat: number) => (lat - data.position.lat) * METERS_PER_DEGREE_LAT;
    const project = (east: number, north: number): [number, number] =>
      minimapProject(east, north, heading, centerX, centerY, scale);

    ctx.save();
    ctx.beginPath();
    ctx.arc(centerX, centerY, radius, 0, Math.PI * 2);
    ctx.clip();

    ctx.fillStyle = 'rgba(6, 14, 24, 0.9)';
    ctx.fillRect(0, 0, width, height);

    // Forward vision cone: faint wedge where the car is pointed. Heading-up
    // that is always up; north-up it rotates with the vehicle heading.
    const coneAngle = -Math.PI / 2 + (data.northUp ? vehicleHeading : 0);
    ctx.fillStyle = 'rgba(255, 45, 120, 0.055)';
    ctx.beginPath();
    ctx.moveTo(centerX, centerY);
    ctx.arc(centerX, centerY, radius, coneAngle - 0.42, coneAngle + 0.42);
    ctx.closePath();
    ctx.fill();

    // Range rings at half and full range.
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    ctx.lineWidth = 1;
    for (const ring of [0.5, 0.98]) {
      ctx.beginPath();
      ctx.arc(centerX, centerY, radius * ring, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Nearby roads (bounding-box culled; see segmentNearView).
    const margin = range * 1.45;
    ctx.strokeStyle = 'rgba(200, 214, 228, 0.75)';
    ctx.lineWidth = Math.max(2.2, size * 0.016);
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (const road of data.roads) {
      if (!Number.isFinite(road.a.lng + road.a.lat + road.b.lng + road.b.lat)) continue;
      const ax = toEast(road.a.lng);
      const ay = toNorth(road.a.lat);
      const bx = toEast(road.b.lng);
      const by = toNorth(road.b.lat);
      if (!segmentNearView(ax, ay, bx, by, margin)) continue;
      const [x1, y1] = project(ax, ay);
      const [x2, y2] = project(bx, by);
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
    }
    ctx.stroke();

    // Remaining route: dark casing under the accent line so it stays legible
    // over pale roads. Starts at the player so there is never a gap between
    // the arrow and the route; off-view stretches are culled per segment.
    const route = data.route;
    if (route.length > 1) {
      const startIndex = Math.max(
        0,
        Math.min(route.length - 1, Math.floor(data.routeProgress) || 0),
      );
      const traceRoute = () => {
        ctx.beginPath();
        ctx.moveTo(centerX, centerY);
        let penDown = true;
        let prevEast = 0;
        let prevNorth = 0;
        for (let i = startIndex; i < route.length; i++) {
          const east = toEast(route[i][0]);
          const north = toNorth(route[i][1]);
          // One bad vertex must not poison prevEast/prevNorth with NaN
          // and blank the rest of the route.
          if (!Number.isFinite(east) || !Number.isFinite(north)) { penDown = false; continue; }
          if (i > startIndex && !segmentNearView(prevEast, prevNorth, east, north, margin)) {
            penDown = false;
          } else {
            const [x, y] = project(east, north);
            if (penDown) {
              ctx.lineTo(x, y);
            } else {
              // Re-entering the view: start from the previous vertex so a
              // long segment crossing the minimap is still drawn.
              const [px, py] = project(prevEast, prevNorth);
              ctx.moveTo(px, py);
              ctx.lineTo(x, y);
            }
            penDown = true;
          }
          prevEast = east;
          prevNorth = north;
        }
      };
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.strokeStyle = 'rgba(4, 10, 18, 0.85)';
      ctx.lineWidth = Math.max(4.6, size * 0.028);
      traceRoute();
      ctx.stroke();
      ctx.strokeStyle = ACCENT;
      ctx.lineWidth = Math.max(2.6, size * 0.017);
      traceRoute();
      ctx.stroke();
    }

    // Destination: always drawn (even with no route). When it is beyond the
    // minimap range it is pinned to the rim as a chevron pointing outward,
    // so the driver still gets a bearing to it.
    if (Number.isFinite(data.destination.lat) && Number.isFinite(data.destination.lng)) {
      const [rawX, rawY] = project(toEast(data.destination.lng), toNorth(data.destination.lat));
      const marker = clampToRim(rawX, rawY, centerX, centerY, radius - 13);
      if (marker.clamped) {
        const angle = Math.atan2(marker.y - centerY, marker.x - centerX);
        ctx.save();
        ctx.translate(marker.x, marker.y);
        ctx.rotate(angle);
        ctx.fillStyle = ACCENT;
        ctx.strokeStyle = INK;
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
      } else {
        ctx.fillStyle = ACCENT;
        ctx.strokeStyle = 'rgba(255, 45, 120, 0.35)';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.arc(marker.x, marker.y, Math.max(3.5, size * 0.022), 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = INK;
        ctx.beginPath();
        ctx.arc(marker.x, marker.y, Math.max(1.4, size * 0.009), 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();

    // Compass ticks on the rim, rotating with heading (long tick = north).
    ctx.strokeStyle = 'rgba(238, 247, 255, 0.35)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let bearing = 0; bearing < 360; bearing += 30) {
      const angle = ((bearing * Math.PI) / 180) - heading - Math.PI / 2;
      const tickLength = bearing === 0 ? 9 : 5;
      ctx.moveTo(
        centerX + Math.cos(angle) * (radius - 1),
        centerY + Math.sin(angle) * (radius - 1),
      );
      ctx.lineTo(
        centerX + Math.cos(angle) * (radius - 1 - tickLength),
        centerY + Math.sin(angle) * (radius - 1 - tickLength),
      );
    }
    ctx.stroke();

    // Player arrow at the center (always points up = direction of travel).
    const arrow = size * 0.045;
    ctx.save();
    ctx.translate(centerX, centerY);
    if (data.northUp) ctx.rotate(vehicleHeading);
    ctx.translate(-centerX, -centerY);
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(centerX, centerY - arrow * 1.4);
    ctx.lineTo(centerX + arrow, centerY + arrow);
    ctx.lineTo(centerX, centerY + arrow * 0.5);
    ctx.lineTo(centerX - arrow, centerY + arrow);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    // North badge on the rim.
    const badgeR = radius - 12;
    const nx = centerX - sinH * badgeR;
    const ny = centerY - cosH * badgeR;
    ctx.fillStyle = INK;
    ctx.strokeStyle = 'rgba(255, 45, 120, 0.45)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(nx, ny, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = ACCENT;
    ctx.font = '700 10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', nx, ny + 0.5);
  }
}
