/**
 * Hud tests — formatting/geometry helpers plus the Hud class itself against
 * a hand-rolled fake DOM (the suite runs in node, no jsdom). The fake counts
 * text writes so the per-frame caching contract is actually verified.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hud, formatDistance, formatEta, shiftLightCount, tachPoint } from './Hud';

/* ------------------------------------------------------------------ */
/* Fake DOM                                                            */
/* ------------------------------------------------------------------ */

class FakeClassList {
  private readonly set = new Set<string>();
  toggle(name: string, force?: boolean): boolean {
    const on = force ?? !this.set.has(name);
    if (on) this.set.add(name);
    else this.set.delete(name);
    return on;
  }
  add(...names: string[]): void {
    names.forEach((n) => this.set.add(n));
  }
  remove(...names: string[]): void {
    names.forEach((n) => this.set.delete(n));
  }
  contains(name: string): boolean {
    return this.set.has(name);
  }
}

class FakeElement {
  readonly classList = new FakeClassList();
  readonly style: Record<string, string> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  innerHTML = '';
  textWrites = 0;
  private text = '';

  get textContent(): string {
    return this.text;
  }
  set textContent(value: string) {
    this.text = value;
    this.textWrites++;
  }
  get childElementCount(): number {
    return this.children.length;
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }
}

/** Every id/class Hud looks up in index.html, plus the optional dressing. */
function installDom({ lean = false } = {}): Map<string, FakeElement> {
  const els = new Map<string, FakeElement>();
  const add = (selector: string) => {
    const el = new FakeElement();
    els.set(selector, el);
    return el;
  };
  for (const id of [
    '#app', '#speed', '#gear', '#rpm', '#rpm-arc', '#nav-banner', '#nav-icon',
    '#nav-instruction', '#nav-distance', '#remaining', '#eta', '#progress-bar',
    '#status',
  ]) add(id);
  if (!lean) {
    add('.cluster');
    add('#gear-box');
    add('#progress-pct');
    add('#progress-track');
    add('#street-toggle');
    add('#rpm-ticks');
    const lights = add('#shift-lights');
    for (let i = 0; i < 5; i++) lights.appendChild(new FakeElement());
  }
  vi.stubGlobal('document', {
    querySelector: (selector: string) => els.get(selector) ?? null,
    createElementNS: () => new FakeElement(),
  });
  return els;
}

afterEach(() => vi.unstubAllGlobals());

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

describe('formatDistance', () => {
  it('formats meters with sensible rounding tiers', () => {
    expect(formatDistance(0)).toBe('0 m');
    expect(formatDistance(42.4)).toBe('42 m');
    expect(formatDistance(99.4)).toBe('99 m');
    expect(formatDistance(99.6)).toBe('100 m');
    expect(formatDistance(347)).toBe('350 m');
    expect(formatDistance(944)).toBe('940 m');
    expect(formatDistance(990)).toBe('990 m');
  });

  it('switches to kilometers instead of showing 1000 m', () => {
    expect(formatDistance(995)).toBe('1.0 km');
    expect(formatDistance(996)).toBe('1.0 km');
    expect(formatDistance(1000)).toBe('1.0 km');
    expect(formatDistance(12_340)).toBe('12.3 km');
    expect(formatDistance(99_949)).toBe('99.9 km');
    expect(formatDistance(100_000)).toBe('100 km');
    expect(formatDistance(123_456)).toBe('123 km');
  });

  it('never renders negative or non-finite values', () => {
    expect(formatDistance(-50)).toBe('0 m');
    expect(formatDistance(Number.NaN)).toBe('—');
    expect(formatDistance(Number.POSITIVE_INFINITY)).toBe('—');
    expect(formatDistance(Number.NEGATIVE_INFINITY)).toBe('—');
  });
});

describe('formatEta', () => {
  it('formats minutes and seconds', () => {
    expect(formatEta(1)).toBe('0:01');
    expect(formatEta(45)).toBe('0:45');
    expect(formatEta(272)).toBe('4:32');
    expect(formatEta(59.6)).toBe('1:00');
    expect(formatEta(3599)).toBe('59:59');
  });

  it('formats hours, including rounding up into the hour tier', () => {
    expect(formatEta(3599.6)).toBe('1h 00m');
    expect(formatEta(3600)).toBe('1h 00m');
    expect(formatEta(5_430)).toBe('1h 30m');
    expect(formatEta(36_000)).toBe('10h 00m');
  });

  it('shows a dash for zero or invalid values', () => {
    expect(formatEta(0)).toBe('—');
    expect(formatEta(-10)).toBe('—');
    expect(formatEta(Number.NaN)).toBe('—');
    expect(formatEta(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('shiftLightCount', () => {
  it('lights progressively, every threshold reachable below redline', () => {
    expect(shiftLightCount(0, false)).toBe(0);
    expect(shiftLightCount(0.54, false)).toBe(0);
    expect(shiftLightCount(0.55, false)).toBe(1);
    expect(shiftLightCount(0.66, false)).toBe(2);
    expect(shiftLightCount(0.76, false)).toBe(3);
    expect(shiftLightCount(0.84, false)).toBe(4);
    expect(shiftLightCount(0.85, false)).toBe(4);
    expect(shiftLightCount(0.9, false)).toBe(5);
    expect(shiftLightCount(0.99, false)).toBe(5);
  });

  it('lights all five at redline and sanitizes input', () => {
    expect(shiftLightCount(0.2, true)).toBe(5);
    expect(shiftLightCount(Number.NaN, false)).toBe(0);
    expect(shiftLightCount(-1, false)).toBe(0);
    expect(shiftLightCount(2, false)).toBe(5);
  });
});

describe('tachPoint', () => {
  it('places the sweep stops at the lower left and lower right', () => {
    const start = tachPoint(0);
    expect(start.x).toBeCloseTo(40.6, 0);
    expect(start.y).toBeCloseTo(159.4, 0);
    const end = tachPoint(1);
    expect(end.x).toBeCloseTo(159.4, 0);
    expect(end.y).toBeCloseTo(159.4, 0);
  });

  it('passes through the top at half sweep and honours radius', () => {
    const top = tachPoint(0.5);
    expect(top.x).toBeCloseTo(100, 0);
    expect(top.y).toBeCloseTo(16, 0);
    expect(tachPoint(0.5, 50).y).toBeCloseTo(50, 0);
    expect(tachPoint(0.5, 0)).toEqual({ x: 100, y: 100 });
  });

  it('clamps out-of-range fractions', () => {
    expect(tachPoint(-1)).toEqual(tachPoint(0));
    expect(tachPoint(2)).toEqual(tachPoint(1));
    expect(tachPoint(Number.NaN)).toEqual(tachPoint(0));
  });
});

/* ------------------------------------------------------------------ */
/* Hud class                                                           */
/* ------------------------------------------------------------------ */

describe('Hud construction', () => {
  it('throws when a required element is missing', () => {
    installDom();
    vi.stubGlobal('document', {
      querySelector: () => null,
      createElementNS: () => new FakeElement(),
    });
    expect(() => new Hud()).toThrow('HUD element not found: #app');
  });

  it('builds tach ticks once and leaves them alone on a second Hud', () => {
    const els = installDom();
    new Hud();
    const ticks = els.get('#rpm-ticks')!;
    expect(ticks.children).toHaveLength(12); // 6 ticks + 6 numerals
    expect(ticks.children[1].textContent).toBe('1');
    expect(ticks.children[11].textContent).toBe('6');
    expect(ticks.children[10].getAttribute('class')).toContain('tacho-tick-red');
    new Hud();
    expect(ticks.children).toHaveLength(12);
  });

  it('works on a lean page without the optional dressing', () => {
    const els = installDom({ lean: true });
    const hud = new Hud();
    hud.setSpeed(50, '3', 3000, 0.4, false);
    hud.setNavigation({ direction: 'left', distance: 120 });
    hud.setRouteInfo(800, 90, 0.5);
    hud.setStatus('NAVIGATING', 'accent');
    hud.setMode('map');
    expect(els.get('#speed')!.textContent).toBe('50');
    expect(els.get('#app')!.classList.contains('mode-map')).toBe(true);
  });
});

describe('Hud.setSpeed', () => {
  let els: Map<string, FakeElement>;
  let hud: Hud;
  beforeEach(() => {
    els = installDom();
    hud = new Hud();
  });

  it('renders speed, gear and quantized RPM', () => {
    hud.setSpeed(87.6, '4', 4321, 0.59, false);
    expect(els.get('#speed')!.textContent).toBe('88');
    expect(els.get('#gear')!.textContent).toBe('4');
    expect(els.get('#rpm')!.textContent).toBe('4,320 RPM');
    expect(els.get('#rpm-arc')!.style.strokeDasharray).toMatch(/^\d+\.\d 999$/);
  });

  it('caches DOM writes across identical frames', () => {
    hud.setSpeed(60, '3', 3000, 0.37, false);
    const writes = els.get('#speed')!.textWrites;
    hud.setSpeed(60.2, '3', 3005, 0.371, false); // same displayed values
    hud.setSpeed(60.4, '3', 3009, 0.372, false);
    expect(els.get('#speed')!.textWrites).toBe(writes);
    expect(els.get('#rpm')!.textWrites).toBe(1);
  });

  it('sanitizes non-finite and negative readings', () => {
    hud.setSpeed(Number.NaN, '  ', Number.NaN, Number.NaN, false);
    expect(els.get('#speed')!.textContent).toBe('0');
    expect(els.get('#gear')!.textContent).toBe('N');
    expect(els.get('#rpm')!.textContent).toBe('0 RPM');
    expect(els.get('#rpm-arc')!.style.strokeDasharray).toBe('0.0 999');
    hud.setSpeed(-42, 'r', -500, 2, false); // reversing speed, clamped arc
    expect(els.get('#speed')!.textContent).toBe('42');
    expect(els.get('#gear')!.textContent).toBe('R');
  });

  it('marks reverse and neutral on the gear box', () => {
    hud.setSpeed(0, 'N', 900, 0.02, false);
    expect(els.get('#gear-box')!.classList.contains('gear-neutral')).toBe(true);
    hud.setSpeed(5, 'R', 1200, 0.07, false);
    expect(els.get('#gear-box')!.classList.contains('gear-reverse')).toBe(true);
    expect(els.get('#gear-box')!.classList.contains('gear-neutral')).toBe(false);
    hud.setSpeed(20, '1', 2000, 0.2, false);
    expect(els.get('#gear-box')!.classList.contains('gear-reverse')).toBe(false);
  });

  it('lights shift lights progressively and flashes all five at redline', () => {
    const lights = els.get('#shift-lights')!;
    const lit = () => lights.children.filter((l) => l.classList.contains('on')).length;
    hud.setSpeed(100, '3', 5000, 0.7, false);
    expect(lit()).toBe(2);
    expect(lights.classList.contains('flashing')).toBe(false);
    hud.setSpeed(130, '3', 6300, 0.92, true);
    expect(lit()).toBe(5);
    expect(lights.classList.contains('flashing')).toBe(true);
    expect(els.get('#rpm-arc')!.classList.contains('redline')).toBe(true);
    expect(els.get('.cluster')!.classList.contains('at-redline')).toBe(true);
    hud.setSpeed(90, '4', 4000, 0.53, false);
    expect(lit()).toBe(0);
    expect(lights.classList.contains('flashing')).toBe(false);
    expect(els.get('#rpm-arc')!.classList.contains('redline')).toBe(false);
    expect(els.get('.cluster')!.classList.contains('at-redline')).toBe(false);
  });
});

describe('Hud.setNavigation', () => {
  let els: Map<string, FakeElement>;
  let hud: Hud;
  beforeEach(() => {
    els = installDom();
    hud = new Hud();
  });

  it('hides the banner with no maneuver and shows it again with one', () => {
    hud.setNavigation(null);
    expect(els.get('#nav-banner')!.classList.contains('hidden')).toBe(true);
    expect(els.get('#nav-banner')!.getAttribute('aria-hidden')).toBe('true');
    hud.setNavigation({ direction: 'left', distance: 350 });
    expect(els.get('#nav-banner')!.classList.contains('hidden')).toBe(false);
    expect(els.get('#nav-banner')!.getAttribute('aria-hidden')).toBe('false');
    expect(els.get('#nav-instruction')!.textContent).toBe('Turn left');
    expect(els.get('#nav-distance')!.textContent).toBe('in 350 m');
    expect(els.get('#nav-banner')!.getAttribute('aria-label')).toBe(
      'Next maneuver: Turn left in 350 m',
    );
  });

  it('gives every direction its own icon and instruction', () => {
    const seen = new Set<string>();
    const cases = [
      ['left', 'Turn left'],
      ['right', 'Turn right'],
      ['straight', 'Continue straight'],
      ['uturn', 'Make a U-turn'],
      ['arrive', 'Destination ahead'],
    ] as const;
    for (const [direction, instruction] of cases) {
      hud.setNavigation({ direction, distance: 200 });
      expect(els.get('#nav-instruction')!.textContent).toBe(instruction);
      const icon = els.get('#nav-icon')!.innerHTML;
      expect(icon).toContain('<svg');
      seen.add(icon);
    }
    expect(seen.size).toBe(5);
  });

  it('drops the "in" prefix for arrival and unknown distances', () => {
    hud.setNavigation({ direction: 'arrive', distance: 80 });
    expect(els.get('#nav-distance')!.textContent).toBe('80 m');
    hud.setNavigation({ direction: 'left', distance: Number.NaN });
    expect(els.get('#nav-distance')!.textContent).toBe('—');
  });

  it('heats the banner up as a turn closes in, never for straight', () => {
    const banner = els.get('#nav-banner')!;
    hud.setNavigation({ direction: 'right', distance: 500 });
    expect(banner.classList.contains('nav-near')).toBe(false);
    expect(banner.classList.contains('nav-imminent')).toBe(false);
    hud.setNavigation({ direction: 'right', distance: 180 });
    expect(banner.classList.contains('nav-near')).toBe(true);
    hud.setNavigation({ direction: 'right', distance: 60 });
    expect(banner.classList.contains('nav-imminent')).toBe(true);
    expect(banner.classList.contains('nav-near')).toBe(false);
    hud.setNavigation({ direction: 'straight', distance: 30 });
    expect(banner.classList.contains('nav-imminent')).toBe(false);
    expect(banner.classList.contains('nav-near')).toBe(false);
  });
});

describe('Hud.setRouteInfo / setStatus / setMode', () => {
  let els: Map<string, FakeElement>;
  let hud: Hud;
  beforeEach(() => {
    els = installDom();
    hud = new Hud();
  });

  it('renders remaining, ETA, progress bar, percent and aria value', () => {
    hud.setRouteInfo(12_340, 272, 0.456);
    expect(els.get('#remaining')!.textContent).toBe('12.3 km');
    expect(els.get('#eta')!.textContent).toBe('4:32');
    expect(els.get('#progress-bar')!.style.transform).toBe('scaleX(0.46)');
    expect(els.get('#progress-pct')!.textContent).toBe('46%');
    expect(els.get('#progress-track')!.getAttribute('aria-valuenow')).toBe('46');
  });

  it('clamps progress and sanitizes the rest', () => {
    hud.setRouteInfo(Number.NaN, 0, 2);
    expect(els.get('#remaining')!.textContent).toBe('—');
    expect(els.get('#eta')!.textContent).toBe('—');
    expect(els.get('#progress-pct')!.textContent).toBe('100%');
    hud.setRouteInfo(500, 60, -1);
    expect(els.get('#progress-pct')!.textContent).toBe('0%');
    expect(els.get('#progress-bar')!.style.transform).toBe('scaleX(0)');
  });

  it('swaps status tone classes and defaults to muted', () => {
    const status = els.get('#status')!;
    hud.setStatus('WRONG WAY', 'warn');
    expect(status.textContent).toBe('WRONG WAY');
    expect(status.classList.contains('warn')).toBe(true);
    hud.setStatus('NAVIGATING', 'accent');
    expect(status.classList.contains('accent')).toBe(true);
    expect(status.classList.contains('warn')).toBe(false);
    hud.setStatus('REROUTING');
    expect(status.classList.contains('muted')).toBe(true);
    expect(status.classList.contains('accent')).toBe(false);
  });

  it('keeps the HUD up in both modes, mirroring mode + pressed state', () => {
    hud.setMode('drive');
    expect(els.get('#app')!.classList.contains('mode-drive')).toBe(true);
    expect(els.get('#app')!.classList.contains('mode-map')).toBe(false);
    expect(els.get('#street-toggle')!.getAttribute('aria-pressed')).toBe('false');
    hud.setMode('map');
    expect(els.get('#app')!.classList.contains('mode-map')).toBe(true);
    expect(els.get('#app')!.classList.contains('mode-drive')).toBe(false);
    expect(els.get('#street-toggle')!.getAttribute('aria-pressed')).toBe('true');
    // Nothing about the HUD content is hidden by a mode switch.
    expect(els.get('#nav-banner')!.classList.contains('hidden')).toBe(false);
  });
});
