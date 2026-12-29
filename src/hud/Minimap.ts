/**
 * MinimapRenderer - Compact rotating minimap for the driving HUD.
 * Draws the nearby road network, the remaining route, the destination and the
 * player arrow. North points up when the vehicle faces north.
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
}

const DEFAULT_RANGE = 170;

export class MinimapRenderer {
  private readonly ctx: CanvasRenderingContext2D | null;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d');
  }

  render(data: MinimapData): void {
    const ctx = this.ctx;
    if (!ctx) return;

    const size = Math.min(this.canvas.clientWidth, this.canvas.clientHeight);
    if (size <= 0) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const pixels = Math.round(size * dpr);
    if (this.canvas.width !== pixels || this.canvas.height !== pixels) {
      this.canvas.width = pixels;
      this.canvas.height = pixels;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    const center = size / 2;
    const radius = center - 2;
    const range = data.rangeMeters ?? DEFAULT_RANGE;
    const scale = radius / range;
    const sinH = Math.sin(data.heading);
    const cosH = Math.cos(data.heading);
    const latScale = METERS_PER_DEGREE_LAT * Math.cos((data.position.lat * Math.PI) / 180);
    const toEast = (lng: number) => (lng - data.position.lng) * latScale;
    const toNorth = (lat: number) => (lat - data.position.lat) * METERS_PER_DEGREE_LAT;
    const project = (lng: number, lat: number): [number, number] => {
      const east = toEast(lng);
      const north = toNorth(lat);
      const right = east * cosH - north * sinH;
      const forward = east * sinH + north * cosH;
      return [center + right * scale, center - forward * scale];
    };

    ctx.save();
    ctx.beginPath();
    ctx.arc(center, center, radius, 0, Math.PI * 2);
    ctx.clip();

    ctx.fillStyle = 'rgba(6, 14, 24, 0.9)';
    ctx.fillRect(0, 0, size, size);

    // Subtle range ring
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.07)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(center, center, radius * 0.5, 0, Math.PI * 2);
    ctx.stroke();

    // Nearby roads
    const margin = range * 1.9;
    ctx.strokeStyle = 'rgba(176, 196, 214, 0.4)';
    ctx.lineWidth = Math.max(1.6, size * 0.011);
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (const road of data.roads) {
      const ax = toEast(road.a.lng);
      const ay = toNorth(road.a.lat);
      const bx = toEast(road.b.lng);
      const by = toNorth(road.b.lat);
      if (Math.abs(ax) > margin && Math.abs(bx) > margin) continue;
      if (Math.abs(ay) > margin && Math.abs(by) > margin) continue;
      const [x1, y1] = project(road.a.lng, road.a.lat);
      const [x2, y2] = project(road.b.lng, road.b.lat);
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
    }
    ctx.stroke();

    // Remaining route
    if (data.route.length > 1) {
      ctx.strokeStyle = '#d8ff4f';
      ctx.lineWidth = Math.max(2.6, size * 0.017);
      ctx.lineJoin = 'round';
      ctx.beginPath();
      let started = false;
      for (let i = Math.max(0, data.routeProgress); i < data.route.length; i++) {
        const [x, y] = project(data.route[i][0], data.route[i][1]);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();

      // Destination marker
      const [dx, dy] = project(data.destination.lng, data.destination.lat);
      ctx.fillStyle = '#d8ff4f';
      ctx.strokeStyle = 'rgba(216, 255, 79, 0.35)';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(dx, dy, Math.max(3.5, size * 0.022), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();

    // Player arrow at the center (always points up = direction of travel)
    const arrow = size * 0.045;
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = 'rgba(6, 14, 24, 0.9)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(center, center - arrow * 1.4);
    ctx.lineTo(center + arrow, center + arrow);
    ctx.lineTo(center, center + arrow * 0.5);
    ctx.lineTo(center - arrow, center + arrow);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // North badge on the rim
    const badgeR = radius - 12;
    const nx = center - sinH * badgeR;
    const ny = center - cosH * badgeR;
    ctx.fillStyle = 'rgba(6, 14, 24, 0.92)';
    ctx.beginPath();
    ctx.arc(nx, ny, 9, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#d8ff4f';
    ctx.font = '700 10px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', nx, ny + 0.5);
  }
}
