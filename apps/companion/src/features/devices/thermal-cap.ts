import type { ThermalState } from '@farmslot/mobile-device-video';
import type { ScreenStreamTier } from '@farmslot/protocol';

/** How long a hot phone may still receive `focus` after asking for `grid`. */
const STILL_FOCUS_MS = 5_000;
const COOL_MS = 30_000;

export interface ThermalCapOptions {
  /** The tier to request changed. */
  onChange(): void;
  onTooHot(reason: string): void;
  stillFocusMs?: number;
  coolMs?: number;
}

/**
 * Holds the stream at `grid` while the phone is hot. Another viewer can keep the shared encoder at
 * `focus`; then only snapshots help. A tier change restarts scrcpy and changes the generation under
 * a gesture, so it waits for the finger to lift.
 */
export class ThermalCap {
  private wanted = false;
  private applied = false;
  private touching = false;
  private effective: ScreenStreamTier | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: ThermalCapOptions) {}

  limit(tier: ScreenStreamTier): ScreenStreamTier {
    return this.applied ? 'grid' : tier;
  }

  thermal(state: ThermalState): void {
    if (state === 'critical') return this.options.onTooHot('this phone is too hot for live video');
    clearTimeout(this.timer);
    if (state === 'serious') this.want(true);
    // It cooled before the finger lifted, so there is no cap to remove later.
    else if (!this.applied) this.wanted = false;
    else this.timer = setTimeout(() => this.want(false), this.options.coolMs ?? COOL_MS);
  }

  setTouching(touching: boolean): void {
    this.touching = touching;
    this.apply();
  }

  setEffective(tier: ScreenStreamTier): void {
    this.effective = tier;
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  private want(capped: boolean): void {
    this.wanted = capped;
    this.apply();
    // Hot again while cooling: the check that ran after the first request was cancelled.
    if (capped && this.applied) this.checkLater();
  }

  private apply(): void {
    if (this.touching || this.applied === this.wanted) return;
    this.applied = this.wanted;
    this.options.onChange();
    if (this.applied) this.checkLater();
  }

  private checkLater(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.effective === 'focus')
        this.options.onTooHot('this phone is hot and another viewer keeps the video at 60 FPS');
    }, this.options.stillFocusMs ?? STILL_FOCUS_MS);
  }
}
