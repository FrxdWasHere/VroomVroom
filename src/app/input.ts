/** Unified input: keyboard (physical codes), touch buttons, gamepad.
 * A/D and arrows steer ONLY; nothing here can move the camera. */
export class Input {
  readonly keys = new Set<string>();
  private touch = new Set<string>();
  onReset: (() => void) | null = null;
  onToggleMode: (() => void) | null = null;
  private static CODE: Record<string, string> = {
    KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd', KeyR: 'r', KeyV: 'v',
    ArrowUp: 'arrowup', ArrowDown: 'arrowdown',
    ArrowLeft: 'arrowleft', ArrowRight: 'arrowright', Space: ' ',
  };
  attach(): void {
    window.addEventListener('keydown', (e) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const key = Input.CODE[e.code] ?? e.key.toLowerCase();
      if (key.startsWith('arrow') || key === ' ') e.preventDefault();
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      this.keys.add(key);
      if (e.repeat) return;
      if (key === 'r') this.onReset?.();
      if (key === 'v') this.onToggleMode?.();
    });
    window.addEventListener('keyup', (e) => {
      this.keys.delete(Input.CODE[e.code] ?? e.key.toLowerCase());
    });
    window.addEventListener('blur', () => { this.keys.clear(); this.touch.clear(); });
    const bind = (id: string, key: string) => {
      const el = document.querySelector<HTMLElement>(id);
      if (!el) return;
      const on = (e: Event) => { e.preventDefault(); this.touch.add(key); };
      const off = (e: Event) => { e.preventDefault(); this.touch.delete(key); };
      el.addEventListener('pointerdown', on);
      el.addEventListener('pointerup', off);
      el.addEventListener('pointerleave', off);
      el.addEventListener('pointercancel', off);
    };
    bind('#touch-left', 'a'); bind('#touch-right', 'd');
    bind('#touch-throttle', 'w'); bind('#touch-brake', 's');
  }
  has(key: string): boolean { return this.keys.has(key) || this.touch.has(key); }
  get accelerate(): boolean { return this.has('w') || this.has('arrowup') || this.gamepadAxis().throttle; }
  get brake(): boolean { return this.has('s') || this.has('arrowdown') || this.gamepadAxis().brake; }
  /** -1..1 analog steer; keyboard/touch are digital via steerInputFromKeys upstream. */
  gamepadSteer(): number { return this.gamepadAxis().steer; }
  private gamepadAxis(): { steer: number; throttle: boolean; brake: boolean } {
    try {
      const pad = navigator.getGamepads?.().find(Boolean);
      if (!pad) return { steer: 0, throttle: false, brake: false };
      const x = pad.axes[0] ?? 0;
      return {
        steer: Math.abs(x) < 0.12 ? 0 : Math.max(-1, Math.min(1, x)),
        throttle: (pad.buttons[7]?.value ?? 0) > 0.15,
        brake: (pad.buttons[6]?.value ?? 0) > 0.15,
      };
    } catch { return { steer: 0, throttle: false, brake: false }; }
  }
  clear(): void { this.keys.clear(); this.touch.clear(); }
}
