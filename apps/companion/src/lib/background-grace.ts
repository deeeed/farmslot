import { AppState, type AppStateStatus } from 'react-native';

/** Brief app switches shorter than this keep a healthy gateway socket warm instead of reconnecting. */
export const COMPANION_BACKGROUND_GRACE_MS = 20_000;

export interface BackgroundLifecycleCallbacks {
  isHealthy(): boolean;
  isConnectedOrConnecting(): boolean;
  onPause(): void;
  onResume(wasConnectedBeforeBackground: boolean): void;
}

/**
 * Owns Companion's AppState background/foreground transitions: keeps a healthy socket warm across
 * brief app switches (<20s) while cleanly pausing and releasing sockets on real backgrounding.
 */
export class BackgroundLifecycleController {
  private paused = AppState.currentState === 'background';
  private timer: ReturnType<typeof setTimeout> | null = null;
  private wasConnected = false;
  private subscription: ReturnType<typeof AppState.addEventListener> | null = null;

  constructor(
    private readonly callbacks: BackgroundLifecycleCallbacks,
    private readonly graceMs = COMPANION_BACKGROUND_GRACE_MS,
  ) {
    this.subscription = AppState.addEventListener('change', this.handleAppStateChange);
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get inGraceWindow(): boolean {
    return this.timer !== null;
  }

  /** Called if the OS drops the socket while inside the brief background grace window. */
  handleSocketClosedInGrace(): boolean {
    if (this.timer === null) return false;
    this.enterPause();
    return true;
  }

  /** Called when switching gateway profiles: cancels any pending grace timer and pauses if backgrounded. */
  cancelForProfileSwitch(): void {
    if (this.timer === null) return;
    this.clearTimer();
    this.paused = true;
  }

  dispose(): void {
    this.clearTimer();
    this.paused = false;
    this.subscription?.remove();
    this.subscription = null;
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private enterPause(): void {
    this.clearTimer();
    this.paused = true;
    this.callbacks.onPause();
  }

  private handleAppStateChange = (nextState: AppStateStatus): void => {
    if (nextState === 'background') {
      if (this.paused || this.timer !== null) return;
      this.wasConnected = this.callbacks.isConnectedOrConnecting();
      if (this.callbacks.isHealthy()) {
        this.timer = setTimeout(() => {
          this.timer = null;
          this.enterPause();
        }, this.graceMs);
        if (typeof this.timer === 'object' && 'unref' in this.timer) this.timer.unref();
      } else {
        this.enterPause();
      }
    } else if (nextState === 'active') {
      this.clearTimer();
      this.paused = false;
      this.callbacks.onResume(this.wasConnected);
    }
  };
}
