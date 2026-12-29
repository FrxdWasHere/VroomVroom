/**
 * Hud - Updates the motorsport-style driving HUD (speed, gear, RPM tachometer
 * with shift lights, navigation banner, route info and driving status).
 *
 * Every value is sanitized before it reaches the DOM (non-finite or negative
 * readings can never render as "NaN"), and DOM writes are cached so calling
 * the setters every animation frame only touches what actually changed.
 * Optional decorative elements (shift lights, progress percentage, tach
 * ticks) are looked up null-safely so a leaner page still works.
 */

import type { Maneuver, ManeuverDirection } from '../navigation/RouteNavigation';

export type HudTone = 'accent' | 'muted' | 'warn';
export type ViewMode = 'drive' | 'map';

/** Length of the 270 degree tachometer arc (radius 84 in the SVG). */
const RPM_ARC_LENGTH = 2 * Math.PI * 84 * 0.75;
/** Tachometer geometry shared with index.html (viewBox 0 0 200 200). */
const TACH_CENTER = 100;
const TACH_RADIUS = 84;
/** rpmFraction thresholds at which each of the five shift lights turns on. */
// Redline (6200 rpm) is rpmFraction 0.90, so thresholds must all land
// below it or the top lights are unreachable and 3 jumps straight to 5.
const SHIFT_THRESHOLDS = [0.55, 0.66, 0.76, 0.84, 0.9];

const NAV_ICONS: Record<ManeuverDirection, string> = {
  left: '<svg viewBox="0 0 24 24"><path d="M18 20v-7a4 4 0 0 0-4-4H6"/><path d="m10 5-4 4 4 4"/></svg>',
  right: '<svg viewBox="0 0 24 24"><path d="M6 20v-7a4 4 0 0 1 4-4h8"/><path d="m14 5 4 4-4 4"/></svg>',
  straight: '<svg viewBox="0 0 24 24"><path d="M12 20V5"/><path d="m7 10 5-5 5 5"/></svg>',
  uturn: '<svg viewBox="0 0 24 24"><path d="M17 20v-8a4.5 4.5 0 0 0-9 0v3"/><path d="m4 12 4 4 4-4"/></svg>',
  arrive: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none"/></svg>',
};

const INSTRUCTIONS: Record<ManeuverDirection, string> = {
  left: 'Turn left',
  right: 'Turn right',
  straight: 'Continue straight',
  uturn: 'Make a U-turn',
  arrive: 'Destination ahead',
};

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters)) return '—';
  const clamped = Math.max(0, meters);
  if (clamped >= 100_000) return `${Math.round(clamped / 1000)} km`;
  if (clamped >= 1000) return `${(clamped / 1000).toFixed(1)} km`;
  if (clamped >= 100) {
    const rounded = Math.round(clamped / 10) * 10;
    // 996 m rounds to "1000 m"; show it as 1.0 km instead.
    return rounded >= 1000 ? '1.0 km' : `${rounded} m`;
  }
  return `${Math.round(clamped)} m`;
}

export function formatEta(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  const total = Math.round(seconds);
  if (total >= 3600) {
    const hours = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    return `${hours}h ${String(mins).padStart(2, '0')}m`;
  }
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

/** How many shift lights (0-5) are lit at this point on the tachometer. */
export function shiftLightCount(rpmFraction: number, redline: boolean): number {
  if (redline) return SHIFT_THRESHOLDS.length;
  const fraction = clamp01(rpmFraction);
  return SHIFT_THRESHOLDS.filter((threshold) => fraction >= threshold).length;
}

/**
 * Point on the tachometer arc for an rpmFraction (0 = lower-left stop,
 * 1 = lower-right stop, sweeping 270 degrees over the top).
 */
export function tachPoint(fraction: number, radius: number = TACH_RADIUS): { x: number; y: number } {
  const angle = Math.PI * 0.75 + clamp01(fraction) * Math.PI * 1.5;
  return {
    x: TACH_CENTER + radius * Math.cos(angle),
    y: TACH_CENTER + radius * Math.sin(angle),
  };
}

function must<T extends Element>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`HUD element not found: ${selector}`);
  return element;
}

export class Hud {
  private readonly appEl = must<HTMLElement>('#app');
  private readonly speedEl = must<HTMLElement>('#speed');
  private readonly gearEl = must<HTMLElement>('#gear');
  private readonly rpmEl = must<HTMLElement>('#rpm');
  private readonly rpmArc = must<SVGPathElement>('#rpm-arc');
  private readonly navBanner = must<HTMLElement>('#nav-banner');
  private readonly navIcon = must<HTMLElement>('#nav-icon');
  private readonly navInstruction = must<HTMLElement>('#nav-instruction');
  private readonly navDistance = must<HTMLElement>('#nav-distance');
  private readonly remainingEl = must<HTMLElement>('#remaining');
  private readonly etaEl = must<HTMLElement>('#eta');
  private readonly progressEl = must<HTMLElement>('#progress-bar');
  private readonly statusEl = must<HTMLElement>('#status');

  // Optional motorsport dressing; absent elements are simply skipped.
  private readonly clusterEl = document.querySelector<HTMLElement>('.cluster');
  private readonly gearBoxEl = document.querySelector<HTMLElement>('#gear-box');
  private readonly shiftLightsEl = document.querySelector<HTMLElement>('#shift-lights');
  private readonly progressPctEl = document.querySelector<HTMLElement>('#progress-pct');
  private readonly progressTrackEl = document.querySelector<HTMLElement>('#progress-track');
  private readonly modeToggleEl = document.querySelector<HTMLElement>('#street-toggle');

  private lastSpeed = -1;
  private lastGear = '';
  private lastRpm = -1;
  private lastRpmArc = -1;
  private lastRedline = false;
  private lastShiftLights = -1;
  private lastFlashing = false;
  private lastDirection: ManeuverDirection | null = null;
  private lastInstruction = '';
  private lastNavDistance = '';
  private lastNavUrgency = '';
  private lastNavHidden: boolean | null = null;
  private lastRemaining = '';
  private lastEta = '';
  private lastProgress = -1;
  private lastStatus = '';
  private lastTone: HudTone | null = null;

  constructor() {
    this.buildTachTicks();
  }

  setSpeed(speedKmh: number, gear: string, rpm: number, rpmFraction: number, redline: boolean): void {
    const roundedSpeed = Number.isFinite(speedKmh) ? Math.round(Math.abs(speedKmh)) : 0;
    if (roundedSpeed !== this.lastSpeed) {
      this.speedEl.textContent = String(roundedSpeed);
      this.lastSpeed = roundedSpeed;
    }

    const safeGear = gear.trim() || 'N';
    if (safeGear !== this.lastGear) {
      this.gearEl.textContent = safeGear;
      this.gearBoxEl?.classList.toggle('gear-reverse', safeGear === 'R');
      this.gearBoxEl?.classList.toggle('gear-neutral', safeGear === 'N');
      this.lastGear = safeGear;
    }

    const roundedRpm = Number.isFinite(rpm) ? Math.round(Math.max(0, rpm) / 20) * 20 : 0;
    if (roundedRpm !== this.lastRpm) {
      this.rpmEl.textContent = `${roundedRpm.toLocaleString('en-US')} RPM`;
      this.lastRpm = roundedRpm;
    }

    const arc = Math.round(clamp01(rpmFraction) * 200);
    if (arc !== this.lastRpmArc) {
      this.rpmArc.style.strokeDasharray = `${((arc / 200) * RPM_ARC_LENGTH).toFixed(1)} 999`;
      this.lastRpmArc = arc;
    }

    const safeRedline = redline === true;
    if (safeRedline !== this.lastRedline) {
      this.rpmArc.classList.toggle('redline', safeRedline);
      this.clusterEl?.classList.toggle('at-redline', safeRedline);
      this.lastRedline = safeRedline;
    }

    const lights = shiftLightCount(rpmFraction, safeRedline);
    if (lights !== this.lastShiftLights && this.shiftLightsEl) {
      [...this.shiftLightsEl.children].forEach((light, index) => {
        light.classList.toggle('on', index < lights);
      });
      this.lastShiftLights = lights;
    }
    // Flashing follows redline independently of the light count.
    if (this.shiftLightsEl && safeRedline !== this.lastFlashing) {
      this.shiftLightsEl.classList.toggle('flashing', safeRedline);
      this.lastFlashing = safeRedline;
    }
  }

  setNavigation(maneuver: Maneuver | null): void {
    const hidden = !maneuver;
    if (hidden !== this.lastNavHidden) {
      this.navBanner.classList.toggle('hidden', hidden);
      this.navBanner.setAttribute('aria-hidden', String(hidden));
      this.lastNavHidden = hidden;
    }
    if (!maneuver) return;

    if (maneuver.direction !== this.lastDirection) {
      this.navIcon.innerHTML = NAV_ICONS[maneuver.direction] ?? NAV_ICONS.straight;
      this.lastDirection = maneuver.direction;
    }
    const instruction = INSTRUCTIONS[maneuver.direction] ?? INSTRUCTIONS.straight;
    if (instruction !== this.lastInstruction) {
      this.navInstruction.textContent = instruction;
      this.navBanner.setAttribute('aria-label', `Next maneuver: ${instruction}`);
      this.lastInstruction = instruction;
    }
    const distanceText =
      maneuver.direction === 'arrive'
        ? formatDistance(maneuver.distance)
        : `in ${formatDistance(maneuver.distance)}`;
    if (distanceText !== this.lastNavDistance) {
      this.navDistance.textContent = distanceText;
      this.navBanner.setAttribute('aria-label', `Next maneuver: ${instruction} ${distanceText}`);
      this.lastNavDistance = distanceText;
    }
    // Banner edge heats up as the maneuver closes in.
    const urgency =
      maneuver.direction !== 'straight' && maneuver.distance <= 60
        ? 'imminent'
        : maneuver.direction !== 'straight' && maneuver.distance <= 180
          ? 'near'
          : '';
    if (urgency !== this.lastNavUrgency) {
      this.navBanner.classList.toggle('nav-near', urgency === 'near');
      this.navBanner.classList.toggle('nav-imminent', urgency === 'imminent');
      this.lastNavUrgency = urgency;
    }
  }

  setRouteInfo(remainingMeters: number, etaSeconds: number, progress: number): void {
    const remaining = formatDistance(remainingMeters);
    if (remaining !== this.lastRemaining) {
      this.remainingEl.textContent = remaining;
      this.lastRemaining = remaining;
    }
    const eta = formatEta(etaSeconds);
    if (eta !== this.lastEta) {
      this.etaEl.textContent = eta;
      this.lastEta = eta;
    }
    const percent = Math.round(clamp01(progress) * 100);
    if (percent !== this.lastProgress) {
      this.progressEl.style.transform = `scaleX(${percent / 100})`;
      if (this.progressPctEl) this.progressPctEl.textContent = `${percent}%`;
      this.progressTrackEl?.setAttribute('aria-valuenow', String(percent));
      this.lastProgress = percent;
    }
  }

  setStatus(text: string, tone: HudTone = 'muted'): void {
    if (text === this.lastStatus && tone === this.lastTone) return;
    this.statusEl.textContent = text;
    if (tone !== this.lastTone) {
      this.statusEl.classList.remove('accent', 'muted', 'warn');
      this.statusEl.classList.add(tone);
      this.lastTone = tone;
    }
    this.lastStatus = text;
  }

  setMode(mode: ViewMode): void {
    this.appEl.classList.toggle('mode-drive', mode === 'drive');
    this.appEl.classList.toggle('mode-map', mode === 'map');
    // The toggle button itself (label text, active class) is owned by main;
    // only its pressed state is mirrored here for assistive tech.
    this.modeToggleEl?.setAttribute('aria-pressed', String(mode === 'map'));
  }

  /**
   * Tick marks + numerals (x1000 RPM) around the tachometer. rpmFraction is
   * (rpm - 800) / 6000 in the drivetrain model, so 1k sits just off the
   * lower stop and the 6k redline tick lands at 0.867 of the sweep.
   */
  private buildTachTicks(): void {
    const group = document.querySelector<SVGGElement>('#rpm-ticks');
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
