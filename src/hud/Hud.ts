/**
 * Hud — the driving HUD, shared unchanged by the 3D drive view and the 2D
 * map view (setMode only flips the mode class on #app; nothing here ever
 * hides the HUD).
 *
 * Layout lives in index.html/style.css: speed/gear/tach cluster bottom-right,
 * minimap bottom-left, maneuver banner top-centre, route/ETA card top-left,
 * side previews top-right. This class only writes values into that DOM.
 *
 * Two rules keep it honest at 60 fps:
 *  - every reading is sanitized before it reaches the DOM, so a non-finite
 *    or negative value can never render as "NaN";
 *  - every write is cached, so calling the setters each frame only touches
 *    the nodes whose displayed value actually changed.
 *
 * Required elements throw if missing (a broken page should fail loudly);
 * decorative ones (shift lights, tach ticks, progress %, gear box, mode
 * toggle) are optional and skipped when absent.
 */

import type { Maneuver, ManeuverDirection } from '../navigation/RouteNavigation';

export type HudTone = 'accent' | 'muted' | 'warn';
export type ViewMode = 'drive' | 'map';

/* ------------------------------------------------------------------ */
/* Pure formatting / geometry helpers                                  */
/* ------------------------------------------------------------------ */

const clamp01 = (value: number): number =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

/** "42 m", "350 m", "1.0 km", "12.3 km", "123 km"; "—" when unknown. */
export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters)) return '—';
  const m = Math.max(0, meters);
  if (m >= 100_000) return `${Math.round(m / 1000)} km`;
  if (m >= 1000) return `${(m / 1000).toFixed(1)} km`;
  if (m >= 100) {
    const rounded = Math.round(m / 10) * 10;
    return rounded >= 1000 ? '1.0 km' : `${rounded} m`; // never "1000 m"
  }
  return `${Math.round(m)} m`;
}

/** "0:45", "4:32", "1h 30m"; "—" for zero/unknown. */
export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  const total = Math.round(seconds);
  if (total >= 3600) {
    return `${Math.floor(total / 3600)}h ${String(Math.floor((total % 3600) / 60)).padStart(2, '0')}m`;
  }
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Shift-light thresholds as rpmFraction. Redline (6200 rpm) sits at 0.90,
 * so every threshold must land at or below it or the top lights would be
 * unreachable and the count would jump 3 → 5.
 */
const SHIFT_THRESHOLDS = [0.55, 0.66, 0.76, 0.84, 0.9] as const;

/** How many shift lights (0–5) are lit at this point on the tachometer. */
export function shiftLightCount(rpmFraction: number, redline: boolean): number {
  if (redline) return SHIFT_THRESHOLDS.length;
  const fraction = clamp01(rpmFraction);
  return SHIFT_THRESHOLDS.filter((threshold) => fraction >= threshold).length;
}

/** Tachometer geometry, shared with the SVG in index.html (viewBox 200×200). */
const TACH_CENTER = 100;
const TACH_RADIUS = 84;
const TACH_ARC_LENGTH = 2 * Math.PI * TACH_RADIUS * 0.75; // 270° sweep

/**
 * Point on the tachometer arc for an rpmFraction: 0 is the lower-left stop,
 * 1 the lower-right stop, sweeping 270° over the top.
 */
export function tachPoint(
  fraction: number,
  radius: number = TACH_RADIUS,
): { x: number; y: number } {
  const angle = Math.PI * 0.75 + clamp01(fraction) * Math.PI * 1.5;
  return {
    x: TACH_CENTER + radius * Math.cos(angle),
    y: TACH_CENTER + radius * Math.sin(angle),
  };
}

/* ------------------------------------------------------------------ */
/* Navigation copy                                                     */
/* ------------------------------------------------------------------ */

const NAV_ICONS: Record<ManeuverDirection, string> = {
  left: '<svg viewBox="0 0 24 24"><path d="M18 20v-7a4 4 0 0 0-4-4H6"/><path d="m10 5-4 4 4 4"/></svg>',
  right: '<svg viewBox="0 0 24 24"><path d="M6 20v-7a4 4 0 0 1 4-4h8"/><path d="m14 5 4 4-4 4"/></svg>',
  straight: '<svg viewBox="0 0 24 24"><path d="M12 20V5"/><path d="m7 10 5-5 5 5"/></svg>',
  uturn: '<svg viewBox="0 0 24 24"><path d="M17 20v-8a4.5 4.5 0 0 0-9 0v3"/><path d="m4 12 4 4 4-4"/></svg>',
  arrive: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none"/></svg>',
};

const NAV_INSTRUCTIONS: Record<ManeuverDirection, string> = {
  left: 'Turn left',
  right: 'Turn right',
  straight: 'Continue straight',
  uturn: 'Make a U-turn',
  arrive: 'Destination ahead',
};

/** Banner emphasis as a turn closes in; "continue straight" never heats up. */
type NavUrgency = '' | 'near' | 'imminent';
const navUrgency = (maneuver: Maneuver): NavUrgency => {
  if (maneuver.direction === 'straight' || !Number.isFinite(maneuver.distance)) return '';
  if (maneuver.distance <= 60) return 'imminent';
  if (maneuver.distance <= 180) return 'near';
  return '';
};

/* ------------------------------------------------------------------ */
/* DOM plumbing                                                        */
/* ------------------------------------------------------------------ */

function required<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`HUD element not found: ${selector}`);
  return element;
}

const optional = <T extends Element>(selector: string): T | null =>
  document.querySelector<T>(selector);

/**
 * A cached text node: writes only when the displayed string changes.
 * This is what makes per-frame setter calls cheap.
 */
class TextSlot {
  private shown: string | null = null;
  constructor(private readonly element: HTMLElement | null) {}
  set(text: string): void {
    if (!this.element || text === this.shown) return;
    this.element.textContent = text;
    this.shown = text;
  }
}

/* ------------------------------------------------------------------ */
/* Hud                                                                 */
/* ------------------------------------------------------------------ */

export class Hud {
  private readonly app = required<HTMLElement>('#app');
  private readonly cluster = optional<HTMLElement>('.cluster');
  private readonly gearBox = optional<HTMLElement>('#gear-box');
  private readonly rpmArc = required<SVGPathElement>('#rpm-arc');
  private readonly shiftLights = optional<HTMLElement>('#shift-lights');
  private readonly navBanner = required<HTMLElement>('#nav-banner');
  private readonly navIcon = required<HTMLElement>('#nav-icon');
  private readonly progressBar = required<HTMLElement>('#progress-bar');
  private readonly progressTrack = optional<HTMLElement>('#progress-track');
  private readonly status = required<HTMLElement>('#status');
  private readonly modeToggle = optional<HTMLElement>('#street-toggle');

  private readonly speedText = new TextSlot(required<HTMLElement>('#speed'));
  private readonly gearText = new TextSlot(required<HTMLElement>('#gear'));
  private readonly rpmText = new TextSlot(required<HTMLElement>('#rpm'));
  private readonly navInstructionText = new TextSlot(required<HTMLElement>('#nav-instruction'));
  private readonly navDistanceText = new TextSlot(required<HTMLElement>('#nav-distance'));
  private readonly remainingText = new TextSlot(required<HTMLElement>('#remaining'));
  private readonly etaText = new TextSlot(required<HTMLElement>('#eta'));
  private readonly progressPctText = new TextSlot(optional<HTMLElement>('#progress-pct'));

  // Last-applied state, so unchanged values never touch the DOM.
  private gear = '';
  private arcStep = -1;
  private redline = false;
  private litLights = -1;
  private navDirection: ManeuverDirection | null = null;
  private navLabel = '';
  private urgency: NavUrgency | null = null;
  private navHidden: boolean | null = null;
  private progressPct = -1;
  private statusTone: HudTone | null = null;
  private statusText = '';

  constructor() {
    this.buildTachTicks();
  }

  /** Speed (km/h), gear, RPM readout, tach arc and shift lights. */
  setSpeed(
    speedKmh: number,
    gear: string,
    rpm: number,
    rpmFraction: number,
    redline: boolean,
  ): void {
    this.speedText.set(String(Number.isFinite(speedKmh) ? Math.round(Math.abs(speedKmh)) : 0));

    const safeGear = gear.trim().toUpperCase() || 'N';
    if (safeGear !== this.gear) {
      this.gearText.set(safeGear);
      this.gearBox?.classList.toggle('gear-reverse', safeGear === 'R');
      this.gearBox?.classList.toggle('gear-neutral', safeGear === 'N');
      this.gear = safeGear;
    }

    // Quantize to 20 rpm so the readout doesn't flicker every frame.
    const shownRpm = Number.isFinite(rpm) ? Math.round(Math.max(0, rpm) / 20) * 20 : 0;
    this.rpmText.set(`${shownRpm.toLocaleString('en-US')} RPM`);

    // Quantize the arc to 200 steps for the same reason.
    const step = Math.round(clamp01(rpmFraction) * 200);
    if (step !== this.arcStep) {
      this.rpmArc.style.strokeDasharray = `${((step / 200) * TACH_ARC_LENGTH).toFixed(1)} 999`;
      this.arcStep = step;
    }

    const atRedline = redline === true;
    if (atRedline !== this.redline) {
      this.rpmArc.classList.toggle('redline', atRedline);
      this.cluster?.classList.toggle('at-redline', atRedline);
      this.shiftLights?.classList.toggle('flashing', atRedline);
      this.redline = atRedline;
    }

    const lit = shiftLightCount(rpmFraction, atRedline);
    if (lit !== this.litLights && this.shiftLights) {
      [...this.shiftLights.children].forEach((light, index) =>
        light.classList.toggle('on', index < lit),
      );
      this.litLights = lit;
    }
  }

  /** Next-maneuver banner; pass null when there is no route to announce. */
  setNavigation(maneuver: Maneuver | null): void {
    const hidden = maneuver === null;
    if (hidden !== this.navHidden) {
      this.navBanner.classList.toggle('hidden', hidden);
      this.navBanner.setAttribute('aria-hidden', String(hidden));
      this.navHidden = hidden;
    }
    if (!maneuver) return;

    if (maneuver.direction !== this.navDirection) {
      this.navIcon.innerHTML = NAV_ICONS[maneuver.direction] ?? NAV_ICONS.straight;
      this.navDirection = maneuver.direction;
    }

    const instruction = NAV_INSTRUCTIONS[maneuver.direction] ?? NAV_INSTRUCTIONS.straight;
    const distance = formatDistance(maneuver.distance);
    // "in 350 m" for a turn; a bare distance for arrival/unknown.
    const distanceText =
      maneuver.direction === 'arrive' || distance === '—' ? distance : `in ${distance}`;
    this.navInstructionText.set(instruction);
    this.navDistanceText.set(distanceText);

    const label = `Next maneuver: ${instruction} ${distanceText}`;
    if (label !== this.navLabel) {
      this.navBanner.setAttribute('aria-label', label);
      this.navLabel = label;
    }

    const urgency = navUrgency(maneuver);
    if (urgency !== this.urgency) {
      this.navBanner.classList.toggle('nav-near', urgency === 'near');
      this.navBanner.classList.toggle('nav-imminent', urgency === 'imminent');
      this.urgency = urgency;
    }
  }

  /** Route card: remaining distance, ETA and the progress bar (0–1). */
  setRouteInfo(remainingMeters: number, etaSeconds: number, progress: number): void {
    this.remainingText.set(formatDistance(remainingMeters));
    this.etaText.set(formatEta(etaSeconds));

    const pct = Math.round(clamp01(progress) * 100);
    if (pct !== this.progressPct) {
      this.progressBar.style.transform = `scaleX(${pct / 100})`;
      this.progressPctText.set(`${pct}%`);
      this.progressTrack?.setAttribute('aria-valuenow', String(pct));
      this.progressPct = pct;
    }
  }

  /** Centre-bottom status pill, e.g. NAVIGATING / OFF ROUTE / WRONG WAY. */
  setStatus(text: string, tone: HudTone = 'muted'): void {
    if (text !== this.statusText) {
      this.status.textContent = text;
      this.statusText = text;
    }
    if (tone !== this.statusTone) {
      this.status.classList.remove('accent', 'muted', 'warn');
      this.status.classList.add(tone);
      this.statusTone = tone;
    }
  }

  /**
   * Mirror the view mode onto #app. The HUD itself stays up in both modes —
   * only the map/camera underneath changes. The toggle button's label and
   * active class belong to main; its pressed state is mirrored here.
   */
  setMode(mode: ViewMode): void {
    this.app.classList.toggle('mode-drive', mode === 'drive');
    this.app.classList.toggle('mode-map', mode === 'map');
    this.modeToggle?.setAttribute('aria-pressed', String(mode === 'map'));
  }

  /**
   * Tick marks + numerals (×1000 RPM) around the tach. rpmFraction is
   * (rpm − 800) / 6000 in the drivetrain model, so 1k sits just off the
   * lower stop and the 6k redline tick lands at 0.867 of the sweep.
   * Built once; a second Hud over the same DOM leaves the ticks alone.
   */
  private buildTachTicks(): void {
    const group = optional<SVGGElement>('#rpm-ticks');
    if (!group || group.childElementCount > 0) return;
    const svgNs = 'http://www.w3.org/2000/svg';
    for (let thousands = 1; thousands <= 6; thousands++) {
      const fraction = (thousands * 1000 - 800) / 6000;
      const outer = tachPoint(fraction, TACH_RADIUS + 7);
      const inner = tachPoint(fraction, TACH_RADIUS - 7);
      const tick = document.createElementNS(svgNs, 'line');
      tick.setAttribute('x1', outer.x.toFixed(1));
      tick.setAttribute('y1', outer.y.toFixed(1));
      tick.setAttribute('x2', inner.x.toFixed(1));
      tick.setAttribute('y2', inner.y.toFixed(1));
      tick.setAttribute('class', thousands >= 6 ? 'tacho-tick tacho-tick-red' : 'tacho-tick');
      group.appendChild(tick);

      const labelPoint = tachPoint(fraction, TACH_RADIUS - 19);
      const label = document.createElementNS(svgNs, 'text');
      label.setAttribute('x', labelPoint.x.toFixed(1));
      label.setAttribute('y', labelPoint.y.toFixed(1));
      label.setAttribute('class', 'tacho-tick-label');
      label.textContent = String(thousands);
      group.appendChild(label);
    }
  }
}
