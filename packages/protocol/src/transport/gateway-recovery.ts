import { hasAuthErrorCode } from '../person-session-client.js';

/** One retry/liveness policy; platforms supply sockets and lifecycle/network wake events. */
export type GatewayRecoveryState = 'connecting' | 'connected' | 'disconnected';

export interface GatewayRecoveryOptions {
  enabled(): boolean;
  connect(): void;
  retire(): void;
  canProbe(): boolean;
  /** Must not give up first: the recovery decides when a silent gateway is gone. */
  ping(): Promise<unknown>;
  onResponse?(latencyMs: number, completedAt: number): void;
}

export const GATEWAY_HEARTBEAT_MS = 30_000;
export const GATEWAY_CONNECT_DEADLINE_MS = 20_000;
/** How long a passive heartbeat probe waits while nothing arrives. Any frame restarts the wait. */
export const GATEWAY_PING_DEADLINE_MS = 10_000;
/** How long a wake probe waits while nothing arrives before retiring a stale socket. */
export const GATEWAY_WAKE_PING_DEADLINE_MS = 3_000;
/** The first retry. With doubling, a drop of about three seconds ends before it is mentioned. */
const FIRST_RETRY_MS = 500;
/** The longest wait between failed attempts while the drop is still too short to mention. */
const BRIEF_RETRY_MS = 2_000;
/** A connection that drops sooner than this keeps the retry delay growing. */
export const GATEWAY_STABLE_MS = 10_000;
/** A shorter drop is never mentioned: saved data stays on screen and the client reconnects. */
export const GATEWAY_OUTAGE_NOTICE_MS = 5_000;

/** Network, timeout, and temporary rate-limit errors never revoke a saved login or stop recovery. */
export function gatewayAuthenticationRefused(error: unknown): boolean {
  return [
    'AUTH_REQUIRED',
    'AUTH_FAILED',
    'AUTH_FORBIDDEN',
    'AUTH_PERSON_SESSION_REQUIRED',
    'AUTH_SESSION_ENDED',
    // The key or the client must change, not the connection.
    'AUTH_DPOP_REQUIRED',
    'AUTH_DPOP_INVALID',
    'AUTH_DPOP_UNAVAILABLE',
    // GitHub does not vouch for the person right now: show why instead of retrying behind their back.
    'AUTH_MEMBERSHIP_SUSPENDED',
    'AUTH_MEMBERSHIP_UNVERIFIED',
    // Sign-in field refusals: the person must change what they typed, so reconnecting cannot help.
    'AUTH_TRANSPORT_INSECURE',
    'PAIRING_FAILED',
    'PRINCIPAL_REQUIRED',
  ].some((code) => hasAuthErrorCode(error, code));
}

/**
 * Explicit one-shot sign-in submissions treat rate limits and parameter refusals as terminal so
 * the form shows the real error instead of retrying or falling back to anonymous auth.
 */
export function gatewaySignInSubmissionRefused(error: unknown): boolean {
  return (
    gatewayAuthenticationRefused(error) ||
    hasAuthErrorCode(error, 'AUTH_RATE_LIMITED') ||
    hasAuthErrorCode(error, 'INVALID_PARAMS')
  );
}

export const GATEWAY_OFFLINE_LABEL = 'Gateway offline · Reconnecting…';

/**
 * Whether an outage has lasted long enough to mention. Its clock runs from the drop through every
 * retry, so a notice neither flashes per attempt nor disappears while the next one is made.
 */
export class GatewayOutage {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly listeners = new Set<() => void>();
  private shown = false;

  readonly isShown = (): boolean => this.shown;
  /** Dropped, retrying, and not yet worth mentioning. */
  readonly isBrief = (): boolean => this.timer !== undefined;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Disconnected, or trying to connect. Repeated calls keep the first one's clock. */
  begin(): void {
    if (this.shown || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.show(true);
    }, GATEWAY_OUTAGE_NOTICE_MS);
    unrefTimer(this.timer);
  }

  end(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.show(false);
  }

  private show(shown: boolean): void {
    if (this.shown === shown) return;
    this.shown = shown;
    for (const listener of this.listeners) listener();
  }
}

// Passive recovery must not keep a non-browser host alive by itself.
function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && 'unref' in timer) timer.unref();
}

export class GatewayRecovery {
  readonly outage = new GatewayOutage();
  private state?: GatewayRecoveryState;
  private timer?: ReturnType<typeof setTimeout>;
  private delay = FIRST_RETRY_MS;
  private generation = 0;
  private probing = false;
  private probeStartedAt = 0;
  private probeDeadlineMs = GATEWAY_PING_DEADLINE_MS;
  private probeWakeTriggered = false;
  private reconnectImmediatelyOnDisconnect = false;
  private disposed = false;
  private lastWake = -Infinity;
  private lastHeard = -Infinity;
  private connectedAt?: number;

  constructor(private readonly options: GatewayRecoveryOptions) {}

  update(state: GatewayRecoveryState): void {
    if (!this.enabled()) {
      this.reset();
      return;
    }
    if (state === 'connected') this.outage.end();
    else this.outage.begin();
    if (state === this.state) return;
    this.cancel();
    this.state = state;
    if (state === 'connected') {
      this.reconnectImmediatelyOnDisconnect = false;
      this.connectedAt = Date.now();
      this.schedule(() => this.probe(), GATEWAY_HEARTBEAT_MS);
    } else if (state === 'connecting') {
      this.schedule(() => this.fail(), GATEWAY_CONNECT_DEADLINE_MS);
    } else {
      // Signing in alone proves little: a gateway can accept a client and drop it again at once.
      if (this.connectedAt !== undefined && Date.now() - this.connectedAt >= GATEWAY_STABLE_MS)
        this.delay = FIRST_RETRY_MS;
      // The wait after a drop is never cut short, so a gateway that keeps dropping us gets its rest.
      const attemptFailed = this.connectedAt === undefined;
      this.connectedAt = undefined;
      const immediate = this.reconnectImmediatelyOnDisconnect;
      this.reconnectImmediatelyOnDisconnect = false;
      const delay = immediate
        ? 0
        : attemptFailed && this.outage.isBrief()
          ? Math.min(this.delay, BRIEF_RETRY_MS)
          : this.delay;
      if (!immediate) this.delay = Math.min(this.delay * 2, 30_000);
      this.schedule(() => this.options.connect(), delay);
    }
  }

  /** Focus/visibility/network events bypass the wait, sharing one attempt or ping. */
  wake(): void {
    if (!this.enabled() || this.state === 'connecting') return;
    if (this.probing) {
      this.tightenActiveProbe();
      return;
    }
    if (Date.now() - this.lastWake < 1000) return;
    this.lastWake = Date.now();
    if (this.state === 'connected') this.probe(GATEWAY_WAKE_PING_DEADLINE_MS, true);
    else {
      this.cancel();
      this.state = undefined;
      this.options.connect();
    }
  }

  /** A frame arrived. A large reply can hold a probe's answer back on a slow link. */
  heard(): void {
    this.lastHeard = Date.now();
  }

  /** Start over at once on request. An outage that is already shown stays shown. */
  retry(): void {
    this.cancel();
    this.state = undefined;
    this.connectedAt = undefined;
    this.reconnectImmediatelyOnDisconnect = false;
    this.delay = FIRST_RETRY_MS;
    this.lastWake = -Infinity;
  }

  /** Stop: signed out, paused in the background, or moved to another gateway. */
  reset(): void {
    this.retry();
    this.outage.end();
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }

  private enabled(): boolean {
    return !this.disposed && this.options.enabled();
  }

  private probe(deadlineMs = GATEWAY_PING_DEADLINE_MS, wakeTriggered = false): void {
    if (!this.enabled() || this.state !== 'connected' || this.probing) return;
    if (!this.options.canProbe()) {
      this.schedule(() => this.probe(), GATEWAY_HEARTBEAT_MS);
      return;
    }
    this.cancel();
    this.probing = true;
    const startedAt = Date.now();
    this.probeStartedAt = startedAt;
    this.probeDeadlineMs = deadlineMs;
    this.probeWakeTriggered = wakeTriggered;
    this.lastWake = startedAt;
    const generation = this.generation;
    this.armProbeDeadline();
    void this.options.ping().then(
      (reply) => {
        if (generation !== this.generation || !this.enabled()) return;
        if (!reply || typeof reply !== 'object' || Reflect.get(reply, 'ok') !== true) {
          this.fail();
          return;
        }
        this.probing = false;
        this.probeWakeTriggered = false;
        this.schedule(() => this.probe(), GATEWAY_HEARTBEAT_MS);
        this.options.onResponse?.(Date.now() - startedAt, Date.now());
      },
      () => {
        if (generation === this.generation && this.enabled()) this.fail();
      },
    );
  }

  private armProbeDeadline(): void {
    const remaining =
      Math.max(this.probeStartedAt, this.lastHeard) + this.probeDeadlineMs - Date.now();
    if (remaining <= 0) {
      this.fail();
      return;
    }
    this.schedule(() => this.armProbeDeadline(), remaining);
  }

  /** A wake event joining a passive heartbeat probe tightens its deadline to the wake budget. */
  private tightenActiveProbe(): void {
    if (this.probeDeadlineMs <= GATEWAY_WAKE_PING_DEADLINE_MS && this.probeWakeTriggered) return;
    this.probeDeadlineMs = Math.min(this.probeDeadlineMs, GATEWAY_WAKE_PING_DEADLINE_MS);
    this.probeWakeTriggered = true;
    this.armProbeDeadline();
  }

  private fail(): void {
    if (!this.enabled()) return;
    const wakeRetire = this.probeWakeTriggered && this.connectedAt !== undefined;
    this.cancel();
    this.state = undefined;
    if (wakeRetire) this.reconnectImmediatelyOnDisconnect = true;
    this.options.retire();
  }

  private schedule(callback: () => void, delay: number): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    const generation = this.generation;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (generation === this.generation && this.enabled()) callback();
    }, delay);
    unrefTimer(this.timer);
  }

  private cancel(): void {
    this.generation++;
    this.probing = false;
    this.probeWakeTriggered = false;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
