/**
 * Minimap tests — projection/culling/clamping helpers plus the renderer
 * itself against a recording fake canvas context (node env, no jsdom).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MinimapRenderer,
  clampRange,
  clampToRim,
  minimapProject,
  segmentNearView,
  type MinimapData,
} from './Minimap';

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

describe('minimapProject', () => {
  it('puts north up and east right when facing north', () => {
    expect(minimapProject(0, 100, 0, 50, 50, 1)).toEqual([50, -50]);
    expect(minimapProject(100, 0, 0, 50, 50, 1)).toEqual([150, 50]);
    expect(minimapProject(0, -100, 0, 50, 50, 1)).toEqual([50, 150]);
    expect(minimapProject(-100, 0, 0, 50, 50, 1)).toEqual([-50, 50]);
  });

  it('rotates with heading: facing east, east is up and north is left', () => {
    const [eastX, eastY] = minimapProject(100, 0, Math.PI / 2, 50, 50, 1);
    expect(eastX).toBeCloseTo(50, 5);
    expect(eastY).toBeCloseTo(-50, 5);
    const [northX, northY] = minimapProject(0, 100, Math.PI / 2, 50, 50, 1);
    expect(northX).toBeCloseTo(-50, 5);
    expect(northY).toBeCloseTo(50, 5);
  });

  it('facing south flips both axes; the vehicle stays at centre', () => {
    const [x, y] = minimapProject(0, 100, Math.PI, 50, 50, 1);
    expect(x).toBeCloseTo(50, 5);
    expect(y).toBeCloseTo(150, 5);
    expect(minimapProject(0, 0, 1.23, 50, 50, 2)).toEqual([50, 50]);
  });

  it('scales meters to pixels', () => {
    expect(minimapProject(0, 170, 0, 95, 95, 0.5)).toEqual([95, 10]);
  });
});

describe('segmentNearView', () => {
  it('keeps segments inside the view, boundary included', () => {
    expect(segmentNearView(-10, -10, 10, 10, 100)).toBe(true);
    expect(segmentNearView(100, 0, 300, 0, 100)).toBe(true);
  });

  it('keeps a long road crossing the view with both endpoints far away', () => {
    expect(segmentNearView(-1000, 5, 1000, 5, 100)).toBe(true);
    expect(segmentNearView(5, -1000, 5, 1000, 100)).toBe(true);
  });

  it('culls segments entirely beyond one side', () => {
    expect(segmentNearView(200, 0, 400, 50, 100)).toBe(false);
    expect(segmentNearView(0, -400, 50, -200, 100)).toBe(false);
    expect(segmentNearView(-400, 200, -200, 400, 100)).toBe(false);
  });
});

describe('clampRange', () => {
  it('defaults and clamps', () => {
    expect(clampRange(undefined)).toBe(170);
    expect(clampRange(Number.NaN)).toBe(170);
    expect(clampRange(Number.POSITIVE_INFINITY)).toBe(170);
    expect(clampRange(0)).toBe(40);
    expect(clampRange(-100)).toBe(40);
    expect(clampRange(5000)).toBe(1000);
    expect(clampRange(70)).toBe(70); // turn preview
    expect(clampRange(800)).toBe(800); // route preview
  });
});

describe('clampToRim', () => {
  it('leaves in-range points untouched', () => {
    expect(clampToRim(60, 50, 50, 50, 40)).toEqual({ x: 60, y: 50, clamped: false });
    expect(clampToRim(50, 50, 50, 50, 40)).toEqual({ x: 50, y: 50, clamped: false });
    expect(clampToRim(90, 50, 50, 50, 40)).toEqual({ x: 90, y: 50, clamped: false });
  });

  it('pins out-of-range points to the rim along their bearing', () => {
    expect(clampToRim(250, 50, 50, 50, 40)).toEqual({ x: 90, y: 50, clamped: true });
    expect(clampToRim(50, -150, 50, 50, 40)).toEqual({ x: 50, y: 10, clamped: true });
    const diagonal = clampToRim(150, -50, 50, 50, 40);
    expect(Math.hypot(diagonal.x - 50, diagonal.y - 50)).toBeCloseTo(40, 5);
    expect(diagonal.clamped).toBe(true);
  });
});

/* ------------------------------------------------------------------ */
/* Renderer against a recording fake canvas                            */
/* ------------------------------------------------------------------ */

type Call = { method: string; args: unknown[] };

class FakeCtx {
  readonly calls: Call[] = [];
  fillStyle = '';
  strokeStyle = '';
  lineWidth = 1;
  lineCap = '';
  lineJoin = '';
  font = '';
  textAlign = '';
  textBaseline = '';
  private record(method: string) {
    return (...args: unknown[]) => this.calls.push({ method, args });
  }
  setTransform = this.record('setTransform');
  clearRect = this.record('clearRect');
  save = this.record('save');
  restore = this.record('restore');
  beginPath = this.record('beginPath');
  arc = this.record('arc');
  rect = this.record('rect');
  clip = this.record('clip');
  fillRect = this.record('fillRect');
  moveTo = this.record('moveTo');
  lineTo = this.record('lineTo');
  closePath = this.record('closePath');
  stroke = this.record('stroke');
  fill = this.record('fill');
  translate = this.record('translate');
  rotate = this.record('rotate');
  fillText = this.record('fillText');

  count(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }
  argsOf(method: string): unknown[][] {
    return this.calls.filter((c) => c.method === method).map((c) => c.args);
  }
}

function makeCanvas(clientWidth: number, clientHeight: number, ctx: FakeCtx | null) {
  return {
    clientWidth,
    clientHeight,
    width: 300,
    height: 150,
    getContext: () => ctx,
  } as unknown as HTMLCanvasElement;
}

const ORIGIN = { lng: 121.0, lat: 14.8 };
/** ~56 m north / ~54 m east of ORIGIN, well inside the 170 m range. */
const NEAR = { lng: 121.0005, lat: 14.8005 };
const FAR = { lng: 121.05, lat: 14.85 };

function data(overrides: Partial<MinimapData> = {}): MinimapData {
  return {
    position: ORIGIN,
    heading: 0,
    roads: [{ a: ORIGIN, b: NEAR }],
    route: [
      [ORIGIN.lng, ORIGIN.lat],
      [NEAR.lng, NEAR.lat],
    ],
    routeProgress: 0,
    destination: NEAR,
    ...overrides,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('MinimapRenderer', () => {
  it('draws roads, route (casing + accent), destination, arrow and N badge', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const ctx = new FakeCtx();
    new MinimapRenderer(makeCanvas(196, 196, ctx)).render(data());
    expect(ctx.count('clip')).toBe(1);
    expect(ctx.count('stroke')).toBeGreaterThanOrEqual(3); // roads + 2 route passes
    expect(ctx.argsOf('fillText')).toEqual([['N', expect.any(Number), expect.any(Number)]]);
    // Square canvas clips to a circle.
    expect(ctx.count('arc')).toBeGreaterThanOrEqual(1);
    expect(ctx.count('rect')).toBe(0);
  });

  it('sizes the backing store by DPR, capped at 2x', () => {
    vi.stubGlobal('window', { devicePixelRatio: 3 });
    const ctx = new FakeCtx();
    const canvas = makeCanvas(196, 196, ctx);
    new MinimapRenderer(canvas).render(data());
    expect(canvas.width).toBe(392);
    expect(canvas.height).toBe(392);
    expect(ctx.argsOf('setTransform')[0]).toEqual([2, 0, 0, 2, 0, 0]);
  });

  it('clears instead of freezing on a non-finite position', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const ctx = new FakeCtx();
    new MinimapRenderer(makeCanvas(196, 196, ctx)).render(
      data({ position: { lng: Number.NaN, lat: 14.8 } }),
    );
    expect(ctx.count('clearRect')).toBe(1);
    expect(ctx.count('stroke')).toBe(0);
  });

  it('is a no-op without a 2d context or with zero size', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    expect(() => new MinimapRenderer(makeCanvas(196, 196, null)).render(data())).not.toThrow();
    const ctx = new FakeCtx();
    new MinimapRenderer(makeCanvas(0, 0, ctx)).render(data());
    expect(ctx.calls).toHaveLength(0);
  });

  it('pins an out-of-range destination to the rim as a chevron', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const ctx = new FakeCtx();
    new MinimapRenderer(makeCanvas(196, 196, ctx)).render(data({ destination: FAR }));
    // Chevron = translated + rotated save block; in-range dot never rotates.
    expect(ctx.count('rotate')).toBe(1);
    const nearCtx = new FakeCtx();
    new MinimapRenderer(makeCanvas(196, 196, nearCtx)).render(data());
    expect(nearCtx.count('rotate')).toBe(0);
  });

  it('skips a non-finite destination but still draws the rest', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const ctx = new FakeCtx();
    new MinimapRenderer(makeCanvas(196, 196, ctx)).render(
      data({ destination: { lng: Number.NaN, lat: Number.NaN } }),
    );
    expect(ctx.count('stroke')).toBeGreaterThanOrEqual(3);
    expect(ctx.count('fillText')).toBe(1);
  });

  it('survives NaN roads and NaN route vertices', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const ctx = new FakeCtx();
    const renderer = new MinimapRenderer(makeCanvas(196, 196, ctx));
    expect(() =>
      renderer.render(
        data({
          roads: [
            { a: { lng: Number.NaN, lat: 0 }, b: NEAR },
            { a: ORIGIN, b: NEAR },
          ],
          route: [
            [ORIGIN.lng, ORIGIN.lat],
            [Number.NaN, Number.NaN],
            [NEAR.lng, NEAR.lat],
          ],
          heading: Number.NaN,
          routeProgress: Number.NaN,
        }),
      ),
    ).not.toThrow();
    expect(ctx.count('stroke')).toBeGreaterThanOrEqual(3);
  });

  it('handles empty roads/route and progress past the end', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const ctx = new FakeCtx();
    const renderer = new MinimapRenderer(makeCanvas(196, 196, ctx));
    expect(() =>
      renderer.render(data({ roads: [], route: [], routeProgress: 99 })),
    ).not.toThrow();
    expect(ctx.count('fillText')).toBe(1); // badge + arrow still drawn
  });

  it('north-up rotates the player arrow; heading-up keeps it pointing up', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const headingUp = new FakeCtx();
    new MinimapRenderer(makeCanvas(196, 196, headingUp)).render(
      data({ heading: Math.PI / 2, destination: ORIGIN }),
    );
    expect(headingUp.count('rotate')).toBe(0);

    const northUp = new FakeCtx();
    new MinimapRenderer(makeCanvas(196, 196, northUp)).render(
      data({ heading: Math.PI / 2, destination: ORIGIN, northUp: true, rangeMeters: 800 }),
    );
    expect(northUp.argsOf('rotate')).toEqual([[Math.PI / 2]]);
  });

  it('rectangular previews fill their panel instead of clipping a disc', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const ctx = new FakeCtx();
    new MinimapRenderer(makeCanvas(168, 104, ctx)).render(data({ rangeMeters: 70 }));
    expect(ctx.argsOf('rect')).toEqual([[0, 0, 168, 104]]);
    // North badge tucked in the top-right corner.
    expect(ctx.argsOf('fillText')[0][1]).toBe(168 - 9 - 5);
  });

  it('rangeMeters actually scales the projection', () => {
    vi.stubGlobal('window', { devicePixelRatio: 1 });
    const tight = new FakeCtx();
    new MinimapRenderer(makeCanvas(196, 196, tight)).render(
      data({ rangeMeters: 170, roads: [], route: [] }),
    );
    const wide = new FakeCtx();
    new MinimapRenderer(makeCanvas(196, 196, wide)).render(
      data({ rangeMeters: 800, roads: [], route: [] }),
    );
    // Destination dot centre: first small arc after the clip arc. Tighter
    // range pushes the same destination further from centre (98, 98).
    const dot = (ctx: FakeCtx) =>
      ctx.argsOf('arc').find(([, , r]) => (r as number) < 9 && (r as number) > 2)!;
    const dist = (ctx: FakeCtx) => Math.hypot((dot(ctx)[0] as number) - 98, (dot(ctx)[1] as number) - 98);
    expect(dist(tight)).toBeGreaterThan(dist(wide));
  });
});
