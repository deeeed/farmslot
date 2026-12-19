// Pure pointer, wheel and keyboard translation for the device stage (ADR-081 §4.3).
import {
  DEVICE_INPUT_TEXT_MAX,
  type DeviceInputEvent,
  type DeviceNamedKey,
} from '@farmslot/protocol';

export interface VideoFraction {
  u: number;
  v: number;
}

type TouchEvent = Extract<DeviceInputEvent, { type: 'touch' }>;

/** Fingers currently down, so every one of them can be lifted whatever goes wrong. */
export class DeviceGestures {
  private readonly active = new Map<number, { pointerId: number; at: VideoFraction }>();

  /** iOS input takes one finger; Android takes ten. More are ignored, not queued. */
  constructor(private readonly maxFingers = 10) {}

  get pressed(): boolean {
    return this.active.size > 0;
  }

  down(browserPointerId: number, at: VideoFraction | null): TouchEvent | null {
    if (!at || this.active.has(browserPointerId) || this.active.size >= this.maxFingers)
      return null;
    const used = new Set([...this.active.values()].map((finger) => finger.pointerId));
    let pointerId = 0;
    while (used.has(pointerId)) pointerId++;
    this.active.set(browserPointerId, { pointerId, at });
    return { type: 'touch', phase: 'down', pointerId, ...at };
  }

  /** A move over the letterbox sends nothing; the finger stays at its last point. */
  move(browserPointerId: number, at: VideoFraction | null): TouchEvent | null {
    const finger = this.active.get(browserPointerId);
    if (!finger || !at) return null;
    finger.at = at;
    return { type: 'touch', phase: 'move', pointerId: finger.pointerId, ...at };
  }

  /** Always lifts, at the last point inside the picture when the pointer left it. */
  up(browserPointerId: number, at: VideoFraction | null): TouchEvent | null {
    const finger = this.active.get(browserPointerId);
    if (!finger) return null;
    this.active.delete(browserPointerId);
    return { type: 'touch', phase: 'up', pointerId: finger.pointerId, ...(at ?? finger.at) };
  }

  cancelAll(): TouchEvent[] {
    const events = [...this.active.values()].map(
      (finger): TouchEvent => ({
        type: 'touch',
        phase: 'cancel',
        pointerId: finger.pointerId,
        ...finger.at,
      }),
    );
    this.active.clear();
    return events;
  }
}

/** Merge `next` into a waiting event of the same stream, or null when they must both be sent. */
function coalesce(waiting: DeviceInputEvent, next: DeviceInputEvent): DeviceInputEvent | null {
  if (waiting.type === 'touch' && next.type === 'touch')
    return waiting.pointerId === next.pointerId ? next : null;
  if (waiting.type === 'scroll' && next.type === 'scroll')
    return { ...next, dx: waiting.dx + next.dx, dy: waiting.dy + next.dy };
  return null;
}

const canWait = (event: DeviceInputEvent): boolean =>
  event.type === 'scroll' || (event.type === 'touch' && event.phase === 'move');

/**
 * Sends events in order. Moves and scrolls wait while a packet is in flight and the latest wins;
 * downs, lifts, keys and text are never held back and never dropped.
 */
export class DeviceInputPump {
  private inFlight = 0;
  private waiting: DeviceInputEvent | null = null;

  constructor(
    private readonly send: (event: DeviceInputEvent) => Promise<unknown>,
    private readonly onError: (error: unknown) => void,
  ) {}

  push(event: DeviceInputEvent): void {
    if (event.type === 'text' && event.text.length > DEVICE_INPUT_TEXT_MAX) {
      for (const text of splitDeviceText(event.text)) this.push({ type: 'text', text });
      return;
    }
    const merged = this.waiting && coalesce(this.waiting, event);
    if (canWait(event)) {
      if (!merged) this.flush();
      this.waiting = merged ?? event;
      if (this.inFlight === 0) this.flush();
      return;
    }
    // A lift already carries its own position, so the move it replaces is not needed.
    if (merged) this.waiting = null;
    this.flush();
    this.dispatch(event);
  }

  /** Control ended: a waiting move must not reach the next session. */
  clear(): void {
    this.waiting = null;
  }

  private flush(): void {
    const event = this.waiting;
    this.waiting = null;
    if (event) this.dispatch(event);
  }

  private dispatch(event: DeviceInputEvent): void {
    this.inFlight++;
    void this.send(event)
      .catch((error: unknown) => this.onError(error))
      .finally(() => {
        this.inFlight--;
        if (this.inFlight === 0) this.flush();
      });
  }
}

/** Whole code points only, so an emoji is never cut in half. */
export function splitDeviceText(text: string): string[] {
  const parts: string[] = [];
  let part = '';
  for (const char of text) {
    if (part.length + char.length > DEVICE_INPUT_TEXT_MAX) {
      parts.push(part);
      part = '';
    }
    part += char;
  }
  return part ? [...parts, part] : parts;
}

const NAMED_KEYS: Readonly<Record<string, DeviceNamedKey>> = {
  Enter: 'enter',
  Backspace: 'backspace',
  Tab: 'tab',
  Escape: 'escape',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  ArrowUp: 'up',
  ArrowDown: 'down',
};

export interface KeyPress {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  isComposing: boolean;
}

/** Null leaves the key to the browser: shortcuts, and Shift+Tab as the way out of the stage. */
export function deviceKeyEvent(press: KeyPress): DeviceInputEvent | null {
  if (press.ctrlKey || press.metaKey || press.isComposing) return null;
  if (press.key === 'Tab' && press.shiftKey) return null;
  const named = NAMED_KEYS[press.key];
  if (named) return { type: 'key', key: named };
  return [...press.key].length === 1 ? { type: 'text', text: press.key } : null;
}

const WHEEL_LINE_PX = 16;

/** Wheel distance in CSS pixels, whatever unit the browser reported. */
export function wheelPixels(
  wheel: { deltaX: number; deltaY: number; deltaMode: number },
  pageHeight: number,
): { dx: number; dy: number } {
  const unit = wheel.deltaMode === 1 ? WHEEL_LINE_PX : wheel.deltaMode === 2 ? pageHeight : 1;
  return { dx: wheel.deltaX * unit, dy: wheel.deltaY * unit };
}
