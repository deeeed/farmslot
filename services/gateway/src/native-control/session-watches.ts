// Gateway-owned, non-blocking session watches. A session registers a watch and ends its turn; the
// gateway wakes it later by queueing a `[watch:<kind>]` message, so no turn blocks on a poll loop.
import { randomBytes } from 'node:crypto';

import {
  formatNativeSessionWatchWake,
  NATIVE_SESSION_WATCH_LIMITS,
  type NativeSessionWatch,
  type NormalizedNativeSessionWatchCreate,
  sameNativeSessionWatchTarget,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

import { WatchLanes } from './session-watch-lanes.js';
import {
  evaluateWatchTrigger,
  runReason,
  type WatchRunSnapshot,
  type WatchTriggerPorts,
} from './session-watch-triggers.js';
import {
  endedWatch,
  publicWatch,
  type SessionWatchStore,
  type StoredSessionWatch,
  type WatchRequester,
} from './session-watches-store.js';

/** Wake delivery retry after a transient failure (node offline, host restarting). */
const WAKE_RETRY_MS = 30_000;
/** Longest single timer; a far `nextFireAt` re-arms in steps so clock jumps self-correct. */
const MAX_TIMER_MS = 60 * 60_000;
const SESSION_GONE_CODES = new Set(['NATIVE_SESSION_NOT_FOUND', 'NOT_FOUND']);

export type WatchTarget = Pick<
  StoredSessionWatch,
  'executionNodeId' | 'sessionId' | 'ownerPrincipalId'
>;

export interface SessionWatchPorts extends WatchTriggerPorts {
  now(): number;
  sendWake(
    owner: string,
    params: { executionNodeId: string; sessionId: string; commandId: string; text: string },
  ): Promise<unknown>;
  /** Tells the session's admitted viewers that its watches changed. */
  publish(target: WatchTarget): void;
  /** Whether a run or PR watch's creator may still read what it watches. Absent: always. */
  canRead?(requester: WatchRequester): boolean;
  /** A session already recorded closed, so its watches are pruned at startup. */
  sessionClosed?(target: WatchTarget): boolean;
}

export interface SessionWatchHooks {
  /** Each committed transition of one run, in order, with the state that write recorded. */
  observeRun?(runId: string, changed: (transition: WatchRunSnapshot) => void): () => void;
  /** A PR snapshot was refreshed by gateway PR monitoring. */
  observePrs?(changed: (repo: string, pr: number) => void): () => void;
}

function refusedReceipt(receipt: unknown): boolean {
  if (!receipt || typeof receipt !== 'object') return false;
  const r = receipt as Record<string, unknown>;
  return r.state === 'failed' && !r.queued && !r.submitted && !r.accepted;
}

const sessionKey = (w: WatchTarget) => `${w.executionNodeId}\u0000${w.sessionId}`;

export class SessionWatchEngine {
  private timer?: ReturnType<typeof setTimeout>;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private readonly unsubscribe: Array<() => void> = [];
  private readonly runSubscriptions = new Map<string, () => void>();
  private readonly lanes = new WatchLanes();
  private readonly reads = new Set<string>();
  private due?: Promise<void>;
  private dueAgain = false;
  private backoffUntil = 0;
  private running = false;

  constructor(
    readonly store: SessionWatchStore,
    private readonly ports: SessionWatchPorts,
    private readonly hooks: SessionWatchHooks = {},
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    if (this.hooks.observePrs)
      this.unsubscribe.push(this.hooks.observePrs((repo, pr) => this.onPrChanged(repo, pr)));
    // Fallback for missed events: re-check every run and PR watch at the PR poll cadence.
    this.sweepTimer = setInterval(
      () => this.background(this.sweep(), 'sweep'),
      NATIVE_SESSION_WATCH_LIMITS.prPollMs,
    );
    this.sweepTimer.unref();
    this.background(this.recover(), 'recovery');
  }

  stop(): void {
    this.running = false;
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    for (const unsubscribe of this.runSubscriptions.values()) unsubscribe();
    this.runSubscriptions.clear();
    this.lanes.clearAllRetries();
    if (this.timer) clearTimeout(this.timer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.timer = undefined;
    this.sweepTimer = undefined;
  }

  /**
   * After a restart: prune sessions closed meanwhile, redeliver persisted wakes, fire what came
   * due, and re-check run and PR state.
   */
  async recover(): Promise<void> {
    const closed = new Map<string, WatchTarget>();
    for (const watch of this.store.all())
      if (this.ports.sessionClosed?.(watch)) closed.set(sessionKey(watch), watch);
    for (const target of closed.values())
      await this.pruneSession(target.executionNodeId, target.sessionId, target.ownerPrincipalId);
    for (const watch of this.active()) this.subscribeRun(watch);
    for (const watch of this.store.all())
      if (watch.pendingWakes?.length) await this.lanes.run(watch.id, () => this.deliver(watch.id));
    await this.runDue();
    await this.sweep();
  }

  /** Resolves once every queued fire, delivery, cancel and prune has finished. */
  settled(): Promise<void> {
    return this.lanes.idle();
  }

  list(owner: string, node: string, sessionId: string, includeInactive = false) {
    return this.store
      .forSession(node, sessionId)
      .filter((w) => w.ownerPrincipalId === owner && (includeInactive || w.state === 'active'))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(publicWatch);
  }

  async create(
    owner: string,
    input: NormalizedNativeSessionWatchCreate,
    requestedBy?: WatchRequester,
  ): Promise<{ watch: NativeSessionWatch; created: boolean }> {
    const mine = this.store
      .forSession(input.executionNodeId, input.sessionId)
      .filter((w) => w.ownerPrincipalId === owner);
    const existing = mine.find(
      (w) =>
        (input.idempotencyKey && w.idempotencyKey === input.idempotencyKey) ||
        (w.state === 'active' && sameNativeSessionWatchTarget(w.spec, input.spec)),
    );
    if (existing) return { watch: publicWatch(existing), created: false };
    if (
      mine.filter((w) => w.state === 'active').length >=
      NATIVE_SESSION_WATCH_LIMITS.maxActivePerSession
    )
      throw new GatewayMethodError(
        'NATIVE_SESSION_WATCH_LIMIT',
        `A session can hold at most ${NATIVE_SESSION_WATCH_LIMITS.maxActivePerSession} active watches`,
        { userAction: 'Cancel a watch with `farmslot chat unwatch <watchId>` first.' },
      );
    const now = new Date(this.ports.now()).toISOString();
    const eventDriven = input.spec.kind === 'run' || input.spec.kind === 'pr';
    const watch: StoredSessionWatch = {
      id: `w_${randomBytes(6).toString('hex')}`,
      ...input,
      ownerPrincipalId: owner,
      ...(eventDriven && requestedBy ? { requestedBy } : {}),
      state: 'active',
      createdAt: now,
      updatedAt: now,
      ticks: 0,
      ...this.initialSchedule(input.spec),
    };
    await this.commit(watch.id, watch);
    this.subscribeRun(watch);
    this.schedule();
    if (eventDriven) this.background(this.check(watch.id), 'initial check');
    return { watch: publicWatch(watch), created: true };
  }

  /** Owner-fenced: another principal's watch reads as missing. A cancelled watch never wakes. */
  cancel(watchId: string, ownerOf: (node: string) => string): Promise<NativeSessionWatch> {
    return this.lanes.run(watchId, async () => {
      const watch = this.store.get(watchId);
      if (!watch || watch.ownerPrincipalId !== ownerOf(watch.executionNodeId))
        throw new GatewayMethodError('NOT_FOUND', `No watch ${watchId}`);
      if (watch.state !== 'active') return publicWatch(watch);
      const ended = this.ended(watch, 'cancelled', 'cancelled');
      await this.commit(watchId, ended);
      this.retire(watchId);
      this.schedule();
      return publicWatch(ended);
    });
  }

  /** A closed or archived session takes its watches, and their pending wakes, with it. */
  async pruneSession(node: string, sessionId: string, owner: string): Promise<void> {
    const doomed = this.store
      .forSession(node, sessionId)
      .filter((watch) => watch.ownerPrincipalId === owner);
    for (const watch of doomed)
      await this.lanes.run(watch.id, async () => {
        if (!this.store.get(watch.id)) return;
        await this.commit(watch.id, undefined);
        this.retire(watch.id);
      });
    this.schedule();
  }

  /** Fire every timer or interval whose time has come; overlapping calls share one pass. */
  runDue(): Promise<void> {
    if (this.due) {
      this.dueAgain = true;
      return this.due;
    }
    this.due = (async () => {
      do {
        this.dueAgain = false;
        await this.dueOnce();
      } while (this.dueAgain);
    })().finally(() => {
      this.due = undefined;
      this.schedule();
    });
    return this.due;
  }

  onPrChanged(repo: string, pr: number): void {
    for (const watch of this.active())
      if (
        watch.spec.kind === 'pr' &&
        watch.spec.number === pr &&
        watch.spec.repo.toLowerCase() === repo.toLowerCase()
      )
        this.background(this.check(watch.id), 'PR check');
  }

  /** Re-reads every run and PR watch's target; the fallback for a missed event. */
  async sweep(): Promise<void> {
    for (const watch of this.active())
      if (watch.spec.kind === 'run' || watch.spec.kind === 'pr') await this.check(watch.id);
  }

  private background(work: Promise<unknown>, what: string): void {
    this.lanes.track(work);
    void work.then(undefined, (error: unknown) => {
      console.warn(`[session-watches] ${what} failed:`, error);
    });
  }

  private active(): StoredSessionWatch[] {
    return this.store.all().filter((watch) => watch.state === 'active');
  }

  private initialSchedule(spec: NativeSessionWatch['spec']): Partial<StoredSessionWatch> {
    if (spec.kind === 'timer') return { nextFireAt: spec.fireAt };
    if (spec.kind === 'interval')
      return { nextFireAt: new Date(this.ports.now() + spec.intervalMs).toISOString() };
    return {};
  }

  private subscribeRun(watch: StoredSessionWatch): void {
    const { spec } = watch;
    if (spec.kind !== 'run' || watch.state !== 'active' || !this.hooks.observeRun) return;
    if (this.runSubscriptions.has(watch.id)) return;
    const stop = this.hooks.observeRun(spec.runId, (transition) =>
      this.background(
        this.lanes.run(watch.id, () => this.onRunTransition(watch.id, transition)),
        'run transition',
      ),
    );
    this.runSubscriptions.set(watch.id, stop);
  }

  private dropRunSubscription(watchId: string): void {
    this.runSubscriptions.get(watchId)?.();
    this.runSubscriptions.delete(watchId);
  }

  /** A watch that will never wake again drops its run subscription and any delivery retry. */
  private retire(watchId: string): void {
    this.dropRunSubscription(watchId);
    this.lanes.clearRetry(watchId);
  }

  /** Every committed transition is checked in order, so an intermediate state is never lost. */
  private async onRunTransition(watchId: string, transition: WatchRunSnapshot): Promise<void> {
    const watch = this.store.get(watchId);
    if (!watch || watch.state !== 'active' || watch.spec.kind !== 'run') return;
    const reason = runReason(watch.spec, transition);
    if (reason) await this.fire(watch, reason, true);
  }

  /** Reads the run or PR outside the lane, then fires inside it only if still active. */
  private async check(watchId: string): Promise<void> {
    const watch = this.store.get(watchId);
    if (!watch || watch.state !== 'active' || this.reads.has(watchId)) return;
    this.reads.add(watchId);
    let reason: string | undefined;
    try {
      reason = await evaluateWatchTrigger(watch.spec, this.ports);
    } finally {
      this.reads.delete(watchId);
    }
    if (!reason) return;
    const found = reason;
    await this.lanes.run(watchId, async () => {
      const current = this.store.get(watchId);
      if (current?.state === 'active') await this.fire(current, found, true);
    });
  }

  private async dueOnce(): Promise<void> {
    const now = this.ports.now();
    for (const watch of this.active()) {
      if (!watch.nextFireAt || Date.parse(watch.nextFireAt) > now) continue;
      const expectedTicks = watch.ticks;
      try {
        await this.lanes.run(watch.id, () => this.fireDue(watch.id, expectedTicks, now));
      } catch (error) {
        // The fire was rolled back; try the due watches again after a pause, not in a hot loop.
        console.warn(`[session-watches] fire failed for ${watch.id}:`, error);
        this.backoffUntil = this.ports.now() + WAKE_RETRY_MS;
      }
    }
  }

  /** Fires only the deadline this pass saw; another pass that already fired it changed ticks. */
  private async fireDue(watchId: string, expectedTicks: number, now: number): Promise<void> {
    const watch = this.store.get(watchId);
    if (!watch || watch.state !== 'active' || watch.ticks !== expectedTicks) return;
    if (!watch.nextFireAt || Date.parse(watch.nextFireAt) > now) return;
    if (watch.spec.kind === 'timer') await this.fire(watch, 'timer elapsed', true);
    if (watch.spec.kind === 'interval') {
      const tick = watch.ticks + 1;
      await this.fire(watch, `tick ${tick}/${watch.spec.maxTicks}`, tick >= watch.spec.maxTicks);
    }
  }

  /**
   * Runs inside the watch's lane. Records the fired state and appends the wake before sending,
   * so a crash can never fire twice and a later tick never replaces an undelivered one.
   */
  private async fire(watch: StoredSessionWatch, reason: string, final: boolean): Promise<void> {
    const eventDriven = watch.spec.kind === 'run' || watch.spec.kind === 'pr';
    if (
      eventDriven &&
      this.ports.canRead &&
      (!watch.requestedBy || !this.ports.canRead(watch.requestedBy))
    ) {
      await this.commit(watch.id, this.ended(watch, 'cancelled', 'creator lost read access'));
      this.retire(watch.id);
      return;
    }
    const ticks = watch.ticks + 1;
    const now = new Date(this.ports.now()).toISOString();
    const wake = {
      commandId: `watch-${watch.id}-${ticks}`,
      text: formatNativeSessionWatchWake(watch, reason),
    };
    const fired: StoredSessionWatch = {
      ...watch,
      ticks,
      lastFiredAt: now,
      lastReason: reason,
      updatedAt: now,
      pendingWakes: [...(watch.pendingWakes ?? []), wake],
      ...this.afterFire(watch, final),
    };
    await this.commit(watch.id, fired);
    if (fired.state !== 'active') this.dropRunSubscription(watch.id);
    await this.deliver(watch.id);
  }

  private afterFire(watch: StoredSessionWatch, final: boolean): Partial<StoredSessionWatch> {
    if (final)
      return {
        state: watch.spec.kind === 'interval' ? 'expired' : 'fired',
        nextFireAt: undefined,
      };
    if (watch.spec.kind !== 'interval') return {};
    const base = Math.max(Date.parse(watch.nextFireAt ?? '') || 0, this.ports.now());
    return { nextFireAt: new Date(base + watch.spec.intervalMs).toISOString() };
  }

  /**
   * Runs inside the watch's lane. Delivers pending wakes oldest first; a result is recorded only
   * while the watch still exists and still holds that exact wake, so nothing is resurrected.
   */
  private async deliver(watchId: string): Promise<void> {
    for (;;) {
      const watch = this.store.get(watchId);
      const wake = watch?.pendingWakes?.[0];
      if (!watch || !wake) return;
      let receipt: unknown;
      try {
        receipt = await this.ports.sendWake(watch.ownerPrincipalId, {
          executionNodeId: watch.executionNodeId,
          sessionId: watch.sessionId,
          commandId: wake.commandId,
          text: wake.text,
        });
      } catch (error) {
        await this.deliveryFailed(watchId, error);
        return;
      }
      const current = this.store.get(watchId);
      if (!current || current.pendingWakes?.[0]?.commandId !== wake.commandId) return;
      const refused = refusedReceipt(receipt);
      const next = refused
        ? this.ended(current, 'cancelled', 'session refused the wake')
        : { ...current, pendingWakes: current.pendingWakes.slice(1) };
      try {
        await this.commit(watchId, next);
      } catch (error) {
        // The wake stays pending on disk; its redelivery reuses the command id the host dedups.
        console.warn(`[session-watches] recording delivery failed for ${watchId}:`, error);
        this.retryLater(watchId);
        return;
      }
      this.lanes.clearRetry(watchId);
      if (refused) {
        this.retire(watchId);
        return;
      }
    }
  }

  private async deliveryFailed(watchId: string, error: unknown): Promise<void> {
    const code = (error as { code?: unknown }).code;
    const current = this.store.get(watchId);
    if (current && typeof code === 'string' && SESSION_GONE_CODES.has(code)) {
      await this.commit(watchId, this.ended(current, 'cancelled', 'session is gone'));
      this.retire(watchId);
      return;
    }
    // Transient: the wake stays persisted and is redelivered with the same command id.
    console.warn(`[session-watches] wake delivery failed for ${watchId}:`, error);
    this.retryLater(watchId);
  }

  private retryLater(watchId: string): void {
    if (!this.running) return;
    this.lanes.retry(watchId, WAKE_RETRY_MS, () =>
      this.background(
        this.lanes.run(watchId, () => this.deliver(watchId)),
        'wake redelivery',
      ),
    );
  }

  private ended(
    watch: StoredSessionWatch,
    state: 'cancelled' | 'expired' | 'fired',
    reason: string,
  ): StoredSessionWatch {
    return endedWatch(watch, state, reason, this.ports.now());
  }

  /** Applies one record change durably; a failed write restores the previous record. */
  private async commit(watchId: string, next: StoredSessionWatch | undefined): Promise<void> {
    const previous = this.store.get(watchId);
    if (next) this.store.put(next);
    else this.store.remove(watchId);
    try {
      await this.store.flush();
    } catch (error) {
      if (previous) this.store.put(previous);
      else this.store.remove(watchId);
      throw error;
    }
    const target = next ?? previous;
    if (target) this.ports.publish(target);
  }

  /** One timer for the earliest due watch, never earlier than a failure backoff. */
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.running) return;
    const due = this.active()
      .map((watch) => (watch.nextFireAt ? Date.parse(watch.nextFireAt) : NaN))
      .filter(Number.isFinite);
    if (due.length === 0) return;
    const at = Math.max(Math.min(...due), this.backoffUntil);
    const delay = Math.min(Math.max(0, at - this.ports.now()), MAX_TIMER_MS);
    this.timer = setTimeout(() => this.background(this.runDue(), 'due pass'), delay);
    this.timer.unref();
  }
}
