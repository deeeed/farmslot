// Gateway-owned, non-blocking session watches. A session registers a watch and ends its turn; the
// gateway wakes it later by queueing a `[watch:<kind>]` message, so no turn blocks on a poll loop.
import { randomBytes } from 'node:crypto';

import {
  formatNativeSessionWatchWake,
  NATIVE_SESSION_WATCH_LIMITS,
  type NativeSessionWatch,
  type NativeSessionWatchesChangedPayload,
  type NormalizedNativeSessionWatchCreate,
  sameNativeSessionWatchTarget,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';

import { evaluateWatchTrigger, type WatchTriggerPorts } from './session-watch-triggers.js';
import type { SessionWatchStore, StoredSessionWatch } from './session-watches-store.js';

/** Wake delivery retry after a transient failure (node offline, host restarting). */
const WAKE_RETRY_MS = 30_000;
/** Longest single timer; a far `nextFireAt` re-arms in steps so clock jumps self-correct. */
const MAX_TIMER_MS = 60 * 60_000;
const SESSION_GONE_CODES = new Set(['NATIVE_SESSION_NOT_FOUND', 'NOT_FOUND']);

export interface SessionWatchPorts extends WatchTriggerPorts {
  now(): number;
  sendWake(
    owner: string,
    params: { executionNodeId: string; sessionId: string; commandId: string; text: string },
  ): Promise<unknown>;
  publish(payload: NativeSessionWatchesChangedPayload): void;
}

export interface SessionWatchHooks {
  /** Run ids changed in the run store. */
  observeRuns?(changed: (runId: string) => void): () => void;
  /** A PR snapshot was refreshed by gateway PR monitoring. */
  observePrs?(changed: (repo: string, pr: number) => void): () => void;
}

function publicWatch(watch: StoredSessionWatch): NativeSessionWatch {
  const { ownerPrincipalId: _owner, pendingWake: _pending, ...rest } = watch;
  return rest;
}

function refusedReceipt(receipt: unknown): boolean {
  if (!receipt || typeof receipt !== 'object') return false;
  const r = receipt as Record<string, unknown>;
  return r.state === 'failed' && !r.queued && !r.submitted && !r.accepted;
}

export class SessionWatchEngine {
  private timer?: ReturnType<typeof setTimeout>;
  private prPoll?: ReturnType<typeof setInterval>;
  private readonly unsubscribe: Array<() => void> = [];
  private readonly busy = new Set<string>();
  private readonly inFlight = new Set<Promise<void>>();
  private running = false;

  constructor(
    readonly store: SessionWatchStore,
    private readonly ports: SessionWatchPorts,
    private readonly hooks: SessionWatchHooks = {},
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    if (this.hooks.observeRuns)
      this.unsubscribe.push(this.hooks.observeRuns((runId) => this.onRunChanged(runId)));
    if (this.hooks.observePrs)
      this.unsubscribe.push(this.hooks.observePrs((repo, pr) => this.onPrChanged(repo, pr)));
    this.prPoll = setInterval(() => void this.pollPrs(), NATIVE_SESSION_WATCH_LIMITS.prPollMs);
    this.prPoll.unref();
    void this.recover();
  }

  stop(): void {
    this.running = false;
    for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
    if (this.timer) clearTimeout(this.timer);
    if (this.prPoll) clearInterval(this.prPoll);
    this.timer = undefined;
    this.prPoll = undefined;
  }

  /** After a restart: redeliver persisted wakes, fire what came due, re-check run and PR state. */
  async recover(): Promise<void> {
    for (const watch of this.store.all()) if (watch.pendingWake) await this.deliver(watch.id);
    await this.runDue();
    for (const watch of this.active())
      if (watch.spec.kind === 'run' || watch.spec.kind === 'pr') await this.evaluate(watch.id);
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
    const activeCount = mine.filter((w) => w.state === 'active').length;
    if (activeCount >= NATIVE_SESSION_WATCH_LIMITS.maxActivePerSession)
      throw new GatewayMethodError(
        'NATIVE_SESSION_WATCH_LIMIT',
        `A session can hold at most ${NATIVE_SESSION_WATCH_LIMITS.maxActivePerSession} active watches`,
        { userAction: 'Cancel a watch with `farmslot chat unwatch <watchId>` first.' },
      );
    const now = new Date(this.ports.now()).toISOString();
    const watch: StoredSessionWatch = {
      id: `w_${randomBytes(6).toString('hex')}`,
      ...input,
      ownerPrincipalId: owner,
      state: 'active',
      createdAt: now,
      updatedAt: now,
      ticks: 0,
      ...this.initialSchedule(input.spec),
    };
    this.store.put(watch);
    await this.store.flush();
    this.changed(watch);
    this.schedule();
    if (input.spec.kind === 'run' || input.spec.kind === 'pr') this.track(this.evaluate(watch.id));
    return { watch: publicWatch(watch), created: true };
  }

  /** Owner-fenced: another principal's watch reads as missing. */
  async cancel(watchId: string, ownerOf: (node: string) => string): Promise<NativeSessionWatch> {
    const watch = this.store.get(watchId);
    if (!watch || watch.ownerPrincipalId !== ownerOf(watch.executionNodeId))
      throw new GatewayMethodError('NOT_FOUND', `No watch ${watchId}`);
    if (watch.state !== 'active') return publicWatch(watch);
    const ended = this.end(watch, 'cancelled', 'cancelled');
    await this.store.flush();
    this.changed(ended);
    this.schedule();
    return publicWatch(ended);
  }

  /** A closed or archived session takes its watches with it. */
  async pruneSession(node: string, sessionId: string, owner: string): Promise<void> {
    const doomed = this.store
      .forSession(node, sessionId)
      .filter((watch) => watch.ownerPrincipalId === owner);
    if (doomed.length === 0) return;
    for (const watch of doomed) this.store.remove(watch.id);
    await this.store.flush();
    this.ports.publish({ executionNodeId: node, sessionId });
    this.schedule();
  }

  /** Fire every timer or interval whose time has come. */
  async runDue(): Promise<void> {
    const now = this.ports.now();
    for (const watch of this.active()) {
      if (!watch.nextFireAt || Date.parse(watch.nextFireAt) > now) continue;
      if (watch.spec.kind === 'timer') await this.fire(watch.id, 'timer elapsed', true);
      if (watch.spec.kind === 'interval') {
        const final = watch.ticks + 1 >= watch.spec.maxTicks;
        await this.fire(watch.id, `tick ${watch.ticks + 1}/${watch.spec.maxTicks}`, final);
      }
    }
    this.schedule();
  }

  onRunChanged(runId: string): void {
    for (const watch of this.active())
      if (watch.spec.kind === 'run' && watch.spec.runId === runId)
        this.track(this.evaluate(watch.id));
  }

  onPrChanged(repo: string, pr: number): void {
    for (const watch of this.active())
      if (
        watch.spec.kind === 'pr' &&
        watch.spec.number === pr &&
        watch.spec.repo.toLowerCase() === repo.toLowerCase()
      )
        this.track(this.evaluate(watch.id));
  }

  async pollPrs(): Promise<void> {
    for (const watch of this.active()) if (watch.spec.kind === 'pr') await this.evaluate(watch.id);
  }

  /** Resolves once every change-triggered check started so far has finished. */
  async settled(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }

  private track(work: Promise<void>): void {
    const tracked = work.finally(() => this.inFlight.delete(tracked));
    this.inFlight.add(tracked);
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

  private async evaluate(watchId: string): Promise<void> {
    if (this.busy.has(watchId)) return;
    const watch = this.store.get(watchId);
    if (!watch || watch.state !== 'active') return;
    this.busy.add(watchId);
    let reason: string | undefined;
    try {
      reason = await evaluateWatchTrigger(watch.spec, this.ports);
    } catch (error) {
      // A run or PR read failure leaves the watch armed; the next change or poll retries.
      console.warn(`[session-watches] trigger check failed for ${watchId}:`, error);
    } finally {
      this.busy.delete(watchId);
    }
    if (reason) await this.fire(watchId, reason, true);
  }

  /** Persist the fired state and the wake before sending, so a crash can never fire twice. */
  private async fire(watchId: string, reason: string, final: boolean): Promise<void> {
    const watch = this.store.get(watchId);
    if (!watch || watch.state !== 'active' || this.busy.has(`fire:${watchId}`)) return;
    this.busy.add(`fire:${watchId}`);
    try {
      const ticks = watch.ticks + 1;
      const now = new Date(this.ports.now()).toISOString();
      const fired: StoredSessionWatch = {
        ...watch,
        ticks,
        lastFiredAt: now,
        lastReason: reason,
        updatedAt: now,
        pendingWake: {
          commandId: `watch-${watch.id}-${ticks}`,
          text: formatNativeSessionWatchWake(watch, reason),
        },
        ...this.afterFire(watch, final),
      };
      this.store.put(fired);
      await this.store.flush();
      this.changed(fired);
      await this.deliver(watchId);
    } finally {
      this.busy.delete(`fire:${watchId}`);
    }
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

  private async deliver(watchId: string): Promise<void> {
    const watch = this.store.get(watchId);
    const wake = watch?.pendingWake;
    if (!watch || !wake) return;
    try {
      const receipt = await this.ports.sendWake(watch.ownerPrincipalId, {
        executionNodeId: watch.executionNodeId,
        sessionId: watch.sessionId,
        commandId: wake.commandId,
        text: wake.text,
      });
      const current = this.store.get(watchId) ?? watch;
      const { pendingWake: _delivered, ...rest } = current;
      this.store.put(
        refusedReceipt(receipt) ? this.end(rest, 'cancelled', 'session refused the wake') : rest,
      );
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string' && SESSION_GONE_CODES.has(code)) {
        const { pendingWake: _gone, ...rest } = this.store.get(watchId) ?? watch;
        this.store.put(this.end(rest, 'cancelled', 'session is gone'));
      } else {
        // Transient: the wake stays persisted and is redelivered with the same command id.
        console.warn(`[session-watches] wake delivery failed for ${watchId}:`, error);
        this.retryLater(watchId);
        return;
      }
    }
    await this.store.flush();
    this.changed(this.store.get(watchId) ?? watch);
  }

  private retryLater(watchId: string): void {
    if (!this.running) return;
    setTimeout(() => void this.deliver(watchId), WAKE_RETRY_MS).unref();
  }

  private end(
    watch: StoredSessionWatch,
    state: 'cancelled' | 'expired' | 'fired',
    reason: string,
  ): StoredSessionWatch {
    const now = new Date(this.ports.now()).toISOString();
    const { nextFireAt: _next, ...rest } = watch;
    const ended = { ...rest, state, lastReason: reason, updatedAt: now };
    this.store.put(ended);
    return ended;
  }

  private changed(watch: Pick<NativeSessionWatch, 'executionNodeId' | 'sessionId'>): void {
    this.ports.publish({ executionNodeId: watch.executionNodeId, sessionId: watch.sessionId });
  }

  /** One timer for the earliest due watch. */
  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.running) return;
    const due = this.active()
      .map((watch) => (watch.nextFireAt ? Date.parse(watch.nextFireAt) : NaN))
      .filter(Number.isFinite);
    if (due.length === 0) return;
    const delay = Math.min(Math.max(0, Math.min(...due) - this.ports.now()), MAX_TIMER_MS);
    this.timer = setTimeout(() => void this.runDue(), delay);
    this.timer.unref();
  }
}
