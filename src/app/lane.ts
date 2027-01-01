import { movePoint, type GeoPoint } from '../utils/CoordinateConverter';
import { rightLaneOffsetMeters } from '../vehicle/DriveModel';
import { WORLD_SCALE } from './config';

export interface RoadSegment { a: GeoPoint; b: GeoPoint; width?: number; lanes?: number; oneway?: boolean }
export interface LaneSnap {
  point: GeoPoint; angle: number; distance: number;
  width?: number; lanes?: number; wrongWay: boolean;
}

/** Closest road segment, point on the right-hand lane of the legal direction. */
export function snapToRoad(roads: RoadSegment[], point: GeoPoint, direction?: number): LaneSnap | undefined {
  let best: LaneSnap | undefined;
  let bestScore = Infinity;
  const scaleX = WORLD_SCALE * Math.cos((point.lat * Math.PI) / 180);
  for (const { a, b, width, lanes, oneway } of roads) {
    const ax = (a.lng - point.lng) * scaleX, ay = (a.lat - point.lat) * WORLD_SCALE;
    const dx = (b.lng - a.lng) * scaleX, dy = (b.lat - a.lat) * WORLD_SCALE;
    const lengthSq = dx * dx + dy * dy;
    if (lengthSq < 0.01) continue;
    const t = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / lengthSq));
    const distance = Math.hypot(ax + t * dx, ay + t * dy);
    let angle = Math.atan2(dx, dy);
    const wrongWay = oneway === true && direction !== undefined && Math.cos(angle - direction) < 0;
    if (!oneway && direction !== undefined && Math.cos(angle - direction) < 0) angle += Math.PI;
    const score = distance
      + (direction === undefined || oneway ? 0 : (1 - Math.cos(angle - direction)) * 3)
      + (wrongWay ? 2 : 0);
    if (score < bestScore) {
      bestScore = score;
      best = {
        point: { lng: a.lng + t * (b.lng - a.lng), lat: a.lat + t * (b.lat - a.lat) },
        angle, distance, width, lanes, wrongWay,
      };
    }
  }
  if (!best) return undefined;
  best.point = movePoint(best.point, best.angle + Math.PI / 2, rightLaneOffsetMeters(best.width ?? 0, best.lanes));
  return best;
}

/** Lateral (right-positive) offset in metres from `from` to `to` at heading. */
export function lateralRight(from: GeoPoint, to: GeoPoint, heading: number): number {
  const east = (to.lng - from.lng) * WORLD_SCALE * Math.cos((from.lat * Math.PI) / 180);
  const north = (to.lat - from.lat) * WORLD_SCALE;
  return east * Math.cos(heading) - north * Math.sin(heading);
}
export const angleError = (a: number, b: number) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
