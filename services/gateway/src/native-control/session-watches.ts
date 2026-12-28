// Gateway-owned, non-blocking session watches. A session registers a watch and ends its turn; the
// gateway wakes it later by queueing a `[watch:<kind>]` message, so no turn blocks on a poll loop.
import { randomBytes } from 'node:crypto';

import {
  NATIVE_SESSION_WATCH_LIMITS,
  type NativeSessionWatch,
  type NormalizedNativeSessionWatchCreate,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

import { WAKE_RETRY_MS, WatchFiring } from './session-watch-firing.js';
import { WatchLanes } from './session-watch-lanes.js';
import type { SessionWatchHooks, SessionWatchPorts, WatchTarget } from './session-watch-ports.js';
import { QUOTA_WAKE_REASON, QuotaWatches } from './session-watch-quota.js';
import {
  evaluateWatchTrigger,
  runReason,
  type WatchRunSnapshot,
} from './session-watch-triggers.js';
import {
  admitWatch,
  endedWatch,
  publicWatch,
  type SessionWatchStore,
  type StoredSessionWatch,
  type WatchRequester,
} from './session-watches-store.js';

/** Longest single timer; a far `nextFireAt` re-arms in steps so clock jumps self-correct. */
const MAX_TIMER_MS = 60 * 60_000;
/** Startup reconciliation retry: 5s, doubling, at most 5 minutes apart. */
const RECONCILE_BASE_MS = 5_000;
const RECONCILE_MAX_MS = 5 * 60_000;
/** Lane retry key for reconciliation; watch ids start with `w_`. stop() clears it. */
const RECONCILE_RETRY_KEY = 'reconcile';

/** Work queued by an engine that has since stopped; it must not subscribe, send or write. */
class EngineStoppedError extends Error {
  constructor() {
    super('Session watch engine stopped');
  }
}

const sessionKey = (w: Pick<WatchTarget, 'executionNodeId' | 'sessionId'>) =>
  `${w.executionNodeId}\u0000${w.sessionId}`;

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
  /** Bumped by stop(); work queued under an older epoch is dropped. */
  private epoch = 0;
  /** Sessions known closed whose watches are not pruned yet; they never fire or deliver. */
  private readonly closing = new Set<string>();
  private reconcileAttempt = 0;

  private readonly firing: WatchFiring;
  readonly quota: QuotaWatches;

  constructor(
    readonly store: SessionWatchStore,
    private readonly ports: SessionWatchPorts,
    private readonly hooks: SessionWatchHooks = {},
  ) {
    this.quota = new QuotaWatches({
      store,
      ports: ports.quota,
      now: () => ports.now(),
      epoch: () => this.epoch,
      running: () => this.running,
      assertAlive: (epoch) => this.assertAlive(epoch),
      lane: (id, work) => this.lanes.run(id, work),
      create: (owner, input, quota) => this.create(owner, input, undefined, { quota }),
      commit: (id, next, epoch) => this.commit(id, next, epoch),
      retire: (id) => this.retire(id),
      schedule: () => this.schedule(),
      background: (work, what) => this.background(work, what),
    });
    this.firing = new WatchFiring({
      store,
      ports,
      lanes: this.lanes,
      isClosing: (watch) => this.closing.has(sessionKey(watch)),
      running: () => this.running,
      epoch: () => this.epoch,
      assertAlive: (epoch) => this.assertAlive(epoch),
      commit: (id, next, epoch) => this.commit(id, next, epoch),
      retire: (id) => this.retire(id),
      dropRunSubscription: (id) => this.dropRunSubscription(id),
      background: (work, what) => this.background(work, what),
      isStopped: (error) => error instanceof EngineStoppedError,
      admitQuotaWake: (watch, epoch) => this.quota.admit(watch, epoch),
      quotaWakeSent: (watch) => this.quota.observe(watch.executionNodeId, watch.ownerPrincipalId),
    });
  }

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
    this.epoch += 1;
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    for (const unsubscribe of this.runSubscriptions.values()) unsubscribe();
    this.runSubscriptions.clear();
    this.lanes.clearAllRetries();
    this.quota.stop();
    if (this.timer) clearTimeout(this.timer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.timer = undefined;
    this.sweepTimer = undefined;
  }

  /**
   * After a restart: prune sessions closed meanwhile, redeliver persisted wakes, fire what came
   * due, and re-check run and PR state. A failed prune never stops the rest of recovery.
   */
  async recover(): Promise<void> {
    const epoch = this.epoch;
    await this.reconcileClosed();
    this.assertAlive(epoch);
    for (const watch of this.active()) this.subscribeRun(watch);
    for (const watch of this.store.all())
      if (watch.pendingWakes?.length) await this.recoverDelivery(watch.id, epoch);
    this.assertAlive(epoch);
    await this.runDue();
    await this.sweep(epoch);
  }

  /** One watch's failed redelivery or revocation is retried later; recovery goes on. */
  private async recoverDelivery(watchId: string, epoch: number): Promise<void> {
    try {
      await this.lanes.run(watchId, () => this.firing.deliver(watchId, epoch));
    } catch (error) {
      if (error instanceof EngineStoppedError) throw error;
      console.warn(`[session-watches] recovery delivery failed for ${watchId}:`, error);
      this.firing.retryLater(watchId);
    }
  }

  /** Prunes every session recorded closed; one that fails stays excluded and is retried. */
  async reconcileClosed(epoch = this.epoch): Promise<void> {
    this.assertAlive(epoch);
    const closed = new Map<string, WatchTarget>();
    for (const watch of this.store.all())
      if (this.ports.sessionClosed?.(watch)) closed.set(sessionKey(watch), watch);
    let failed = false;
    for (const target of closed.values()) {
      try {
        const { executionNodeId, sessionId, ownerPrincipalId } = target;
        await this.pruneSession(executionNodeId, sessionId, ownerPrincipalId, epoch);
      } catch (error) {
        if (error instanceof EngineStoppedError) throw error;
        // The session stays in `closing`, so its watches cannot wake it while the retry waits.
        console.warn(`[session-watches] prune failed for ${target.sessionId}:`, error);
        failed = true;
      }
    }
    if (!failed) this.reconcileAttempt = 0;
    else if (this.running) {
      const delay = Math.min(RECONCILE_MAX_MS, RECONCILE_BASE_MS * 2 ** this.reconcileAttempt++);
      this.lanes.retry(RECONCILE_RETRY_KEY, delay, () =>
        this.background(this.reconcileClosed(epoch), 'reconcile'),
      );
    }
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

  /**
   * Dedup, the per-session cap, the closed-session check and the insert are decided under the
   * store's write lock, so concurrent creates, or a close racing a queued create, cannot slip by.
   */
  async create(
    owner: string,
    input: NormalizedNativeSessionWatchCreate,
    requestedBy?: WatchRequester,
    extra: Pick<StoredSessionWatch, 'quota'> = {},
  ): Promise<{ watch: NativeSessionWatch; created: boolean }> {
    const epoch = this.epoch;
    const eventDriven = input.spec.kind === 'run' || input.spec.kind === 'pr';
    const { watch, created } = await this.store.transact(() => {
      this.assertAlive(epoch);
      const target = { ...input, ownerPrincipalId: owner };
      if (this.closing.has(sessionKey(target)) || this.ports.sessionClosed?.(target))
        throw new GatewayMethodError('INVALID_PARAMS', 'Session is closed');
      const existing = admitWatch(this.store, owner, input);
      if (existing) return { result: { watch: existing, created: false } };
      const now = new Date(this.ports.now()).toISOString();
      const next: StoredSessionWatch = {
        id: `w_${randomBytes(6).toString('hex')}`,
        ...target,
        ...(eventDriven && requestedBy ? { requestedBy } : {}),
        state: 'active',
        createdAt: now,
        updatedAt: now,
        ticks: 0,
        ...this.initialSchedule(input.spec),
        ...extra,
      };
      return { change: { id: next.id, next }, result: { watch: next, created: true } };
    });
    if (!created) return { watch: publicWatch(watch), created };
    this.ports.publish(watch);
    this.assertAlive(epoch);
    this.subscribeRun(watch);
    this.schedule();
    if (eventDriven) this.background(this.check(watch.id, epoch), 'initial check');
    return { watch: publicWatch(watch), created };
  }

  /** Owner-fenced: another principal's watch reads as missing. A cancelled watch never wakes. */
  cancel(watchId: string, ownerOf: (node: string) => string): Promise<NativeSessionWatch> {
    return this.lanes.run(watchId, async () => {
      const watch = this.store.get(watchId);
      if (!watch || watch.ownerPrincipalId !== ownerOf(watch.executionNodeId))
        throw new GatewayMethodError('NOT_FOUND', `No watch ${watchId}`);
      // A fired or expired watch can still hold an undelivered wake; cancelling drops it.
      if (watch.state !== 'active' && !watch.pendingWakes?.length) return publicWatch(watch);
      const ended = this.ended(watch, 'cancelled', 'cancelled');
      await this.commit(watchId, ended, this.epoch);
      this.retire(watchId);
      this.schedule();
      return publicWatch(ended);
    });
  }

  /** A closed or archived session takes its watches, and their pending wakes, with it. */
  async pruneSession(
    node: string,
    sessionId: string,
    owner: string,
    epoch = this.epoch,
  ): Promise<void> {
    const key = sessionKey({ executionNodeId: node, sessionId });
    this.closing.add(key);
    const doomed = this.store
      .forSession(node, sessionId)
      .filter((watch) => watch.ownerPrincipalId === owner);
    for (const watch of doomed)
      await this.lanes.run(watch.id, async () => {
        if (!this.store.get(watch.id)) return;
        await this.commit(watch.id, undefined, epoch);
        this.retire(watch.id);
      });
    this.closing.delete(key);
    this.schedule();
  }

  /** A session close observed live; a failed prune is retried like startup reconciliation. */
  sessionClosed(node: string, sessionId: string, owner: string): void {
    const epoch = this.epoch;
    this.background(
      // A stopped engine's rejection ends here; only a real prune failure is retried.
      this.pruneSession(node, sessionId, owner, epoch).catch((error: unknown) => {
        if (error instanceof EngineStoppedError) throw error;
        return this.reconcileClosed(epoch);
      }),
      'session close',
    );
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
        this.background(this.check(watch.id, this.epoch), 'PR check');
  }

  /** Re-reads every run and PR watch's target; the fallback for a missed event. */
  async sweep(epoch = this.epoch): Promise<void> {
    this.quota.sweep();
    for (const watch of this.active()) {
      if (watch.spec.kind !== 'run' && watch.spec.kind !== 'pr') continue;
      try {
        await this.check(watch.id, epoch);
      } catch (error) {
        if (error instanceof EngineStoppedError) return;
        // One unreadable run or PR keeps its watch armed; the sweep goes on to the others.
        console.warn(`[session-watches] check failed for ${watch.id}:`, error);
      }
    }
  }

  private background(work: Promise<unknown>, what: string): void {
    this.lanes.track(work);
    void work.then(undefined, (error: unknown) => {
      // Work of a stopped engine ends here by design; it already did nothing.
      if (error instanceof EngineStoppedError) return;
      console.warn(`[session-watches] ${what} failed:`, error);
    });
  }

  private active(): StoredSessionWatch[] {
    return this.store.all().filter((watch) => watch.state === 'active');
  }

  /** Active watches that may fire: a session awaiting its close prune is never due. */
  private dueCandidates(): StoredSessionWatch[] {
    return this.active().filter((watch) => !this.closing.has(sessionKey(watch)));
  }

  private initialSchedule(spec: NativeSessionWatch['spec']): Partial<StoredSessionWatch> {
    if (spec.kind === 'timer') return { nextFireAt: spec.fireAt };
    if (spec.kind === 'interval')
      return { nextFireAt: new Date(this.ports.now() + spec.intervalMs).toISOString() };
    if (spec.kind === 'quota') return { nextFireAt: this.quota.firstWakeAt(spec) };
    return {};
  }

  private subscribeRun(watch: StoredSessionWatch): void {
    const { spec } = watch;
    if (spec.kind !== 'run' || watch.state !== 'active' || !this.hooks.observeRun) return;
    if (this.runSubscriptions.has(watch.id)) return;
    const epoch = this.epoch;
    const stop = this.hooks.observeRun(spec.runId, (transition) =>
      this.background(
        this.lanes.run(watch.id, () => this.onRunTransition(watch.id, transition, epoch)),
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

  private alive(epoch: number): boolean {
    return epoch === this.epoch;
  }

  private assertAlive(epoch: number): void {
    if (!this.alive(epoch)) throw new EngineStoppedError();
  }

  /** Every committed transition is checked in order, so an intermediate state is never lost. */
  private async onRunTransition(
    watchId: string,
    transition: WatchRunSnapshot,
    epoch: number,
  ): Promise<void> {
    const watch = this.store.get(watchId);
    if (!watch || watch.state !== 'active' || watch.spec.kind !== 'run') return;
    const reason = runReason(watch.spec, transition);
    if (reason) await this.firing.fire(watch, reason, true, epoch);
  }

  /** Reads the run or PR outside the lane, then fires inside it only if still active. */
  private async check(watchId: string, epoch: number): Promise<void> {
    this.assertAlive(epoch);
    const watch = this.store.get(watchId);
    if (!watch || watch.state !== 'active' || this.reads.has(watchId)) return;
    if (!this.firing.readable(watch)) {
      await this.lanes.run(watchId, () => this.firing.revoke(watch, epoch));
      return;
    }
    this.reads.add(watchId);
    try {
      const hit = await evaluateWatchTrigger(watch, this.ports);
      this.assertAlive(epoch);
      if (!hit) return;
      await this.lanes.run(watchId, async () => {
        const current = this.store.get(watchId);
        if (current?.state === 'active') await this.firing.apply(current, hit, epoch);
      });
    } finally {
      this.reads.delete(watchId); // Held until the wake commits, so no revision fires twice.
    }
  }

  private async dueOnce(): Promise<void> {
    const epoch = this.epoch;
    const now = this.ports.now();
    for (const watch of this.dueCandidates()) {
      if (!watch.nextFireAt || Date.parse(watch.nextFireAt) > now) continue;
      const expectedTicks = watch.ticks;
      try {
        await this.lanes.run(watch.id, () => this.fireDue(watch.id, expectedTicks, now, epoch));
      } catch (error) {
        if (error instanceof EngineStoppedError) return;
        // The fire was rolled back; try the due watches again after a pause, not in a hot loop.
        console.warn(`[session-watches] fire failed for ${watch.id}:`, error);
        this.backoffUntil = this.ports.now() + WAKE_RETRY_MS;
      }
    }
  }

  /** Fires only the deadline this pass saw; another pass that already fired it changed ticks. */
  private async fireDue(id: string, expectedTicks: number, now: number, epoch: number) {
    const watch = this.store.get(id);
    if (!watch || watch.state !== 'active' || watch.ticks !== expectedTicks) return;
    if (!watch.nextFireAt || Date.parse(watch.nextFireAt) > now) return;
    if (watch.spec.kind === 'timer') await this.firing.fire(watch, 'timer elapsed', true, epoch);
    if (watch.spec.kind === 'quota')
      await this.firing.fire(watch, QUOTA_WAKE_REASON, false, epoch, { nextFireAt: undefined });
    if (watch.spec.kind === 'interval') {
      const tick = watch.ticks + 1;
      const final = tick >= watch.spec.maxTicks;
      await this.firing.fire(watch, `tick ${tick}/${watch.spec.maxTicks}`, final, epoch);
    }
  }

  private ended(
    watch: StoredSessionWatch,
    state: 'cancelled' | 'expired' | 'fired',
    reason: string,
  ): StoredSessionWatch {
    return endedWatch(watch, state, reason, this.ports.now());
  }

  /** One record change through the store's write lock; a stopped engine never writes. */
  private async commit(
    watchId: string,
    next: StoredSessionWatch | undefined,
    epoch: number,
  ): Promise<void> {
    const previous = this.store.get(watchId);
    await this.store.commit(watchId, next, () => this.assertAlive(epoch));
    const target = next ?? previous;
    if (target) this.ports.publish(target);
  }

  /** One timer for the earliest due watch, never earlier than a failure backoff. */
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.running) return;
    const due = this.dueCandidates()
      .map((watch) => (watch.nextFireAt ? Date.parse(watch.nextFireAt) : NaN))
      .filter(Number.isFinite);
    if (due.length === 0) return;
    const at = Math.max(Math.min(...due), this.backoffUntil);
    const delay = Math.min(Math.max(0, at - this.ports.now()), MAX_TIMER_MS);
    this.timer = setTimeout(() => this.background(this.runDue(), 'due pass'), delay);
    this.timer.unref();
  }
}
