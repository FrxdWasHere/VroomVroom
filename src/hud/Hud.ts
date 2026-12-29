/**
 * Hud - Updates the racing-style driving HUD (speed, gear, RPM, navigation,
 * route info and driving status).
 */

import type { Maneuver, ManeuverDirection } from '../navigation/RouteNavigation';

export type HudTone = 'accent' | 'muted' | 'warn';
export type ViewMode = 'drive' | 'map';

/** Length of the 270 degree tachometer arc (radius 84 in the SVG). */
const RPM_ARC_LENGTH = 2 * Math.PI * 84 * 0.75;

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

export function formatDistance(meters: number): string {
  if (!Number.isFinite(meters)) return '—';
  if (meters >= 1000) return `${(meters / 1000).toFixed(1)} km`;
  if (meters >= 100) return `${Math.round(meters / 10) * 10} m`;
  return `${Math.max(0, Math.round(meters))} m`;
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

  private lastSpeed = -1;
  private lastGear = '';
  private lastRpm = -1;
  private lastRpmArc = -1;
  private lastRedline = false;
  private lastDirection: ManeuverDirection | null = null;
  private lastInstruction = '';
  private lastNavDistance = '';
  private lastRemaining = '';
  private lastEta = '';
  private lastProgress = -1;
  private lastStatus = '';
  private lastTone: HudTone | null = null;

  setSpeed(speedKmh: number, gear: string, rpm: number, rpmFraction: number, redline: boolean): void {
    const roundedSpeed = Math.round(speedKmh);
    if (roundedSpeed !== this.lastSpeed) {
      this.speedEl.textContent = String(roundedSpeed);
      this.lastSpeed = roundedSpeed;
    }
    if (gear !== this.lastGear) {
      this.gearEl.textContent = gear;
      this.lastGear = gear;
    }
    const roundedRpm = Math.round(rpm / 20) * 20;
    if (roundedRpm !== this.lastRpm) {
      this.rpmEl.textContent = `${roundedRpm} RPM`;
      this.lastRpm = roundedRpm;
    }
    const arc = Math.round(Math.max(0, Math.min(1, rpmFraction)) * 200);
    if (arc !== this.lastRpmArc) {
      this.rpmArc.style.strokeDasharray = `${((arc / 200) * RPM_ARC_LENGTH).toFixed(1)} 999`;
      this.lastRpmArc = arc;
    }
    if (redline !== this.lastRedline) {
      this.rpmArc.classList.toggle('redline', redline);
      this.lastRedline = redline;
    }
  }

  setNavigation(maneuver: Maneuver | null): void {
    if (!maneuver) {
      this.navBanner.classList.add('hidden');
      return;
    }
    this.navBanner.classList.remove('hidden');
    if (maneuver.direction !== this.lastDirection) {
      this.navIcon.innerHTML = NAV_ICONS[maneuver.direction];
      this.lastDirection = maneuver.direction;
    }
    const instruction = INSTRUCTIONS[maneuver.direction];
    if (instruction !== this.lastInstruction) {
      this.navInstruction.textContent = instruction;
      this.lastInstruction = instruction;
    }
    const distanceText =
      maneuver.direction === 'arrive'
        ? formatDistance(maneuver.distance)
        : `in ${formatDistance(maneuver.distance)}`;
    if (distanceText !== this.lastNavDistance) {
      this.navDistance.textContent = distanceText;
      this.lastNavDistance = distanceText;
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
    const percent = Math.round(Math.max(0, Math.min(1, progress)) * 100);
    if (percent !== this.lastProgress) {
      this.progressEl.style.width = `${percent}%`;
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
  }
}
