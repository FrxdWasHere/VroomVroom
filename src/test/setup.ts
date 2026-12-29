/**
 * Minimal test environment shims.
 * Node does not provide the DOM WheelEvent used by ZoomManager tests.
 */
if (typeof globalThis.WheelEvent === 'undefined') {
  class WheelEventShim {
    type: string;
    deltaY: number;

    constructor(type: string, init?: { deltaY?: number }) {
      this.type = type;
      this.deltaY = init?.deltaY ?? 0;
    }

    preventDefault(): void {
      // no-op for tests
    }
  }

  (globalThis as unknown as { WheelEvent: typeof WheelEvent }).WheelEvent =
    WheelEventShim as unknown as typeof WheelEvent;
}
