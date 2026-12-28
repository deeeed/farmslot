// Firing and wake delivery for one session watch, always run inside that watch's lane.
import {
  formatNativeSessionWatchWake,
  NATIVE_SESSION_COMMAND_SUPERSEDED,
} from '@farmslot/protocol';

import type { WatchLanes } from './session-watch-lanes.js';
import type { SessionWatchPorts } from './session-watch-ports.js';
import type { WatchTriggerHit } from './session-watch-triggers.js';
import {
  endedWatch,
  type SessionWatchStore,
  type StoredSessionWatch,
} from './session-watches-store.js';

/** Wake delivery retry after a transient failure (node offline, host restarting). */
export const WAKE_RETRY_MS = 30_000;
const SESSION_GONE_CODES = new Set(['NATIVE_SESSION_NOT_FOUND', 'NOT_FOUND']);

/** What firing needs from its engine: shared state plus the engine-owned guards. */
export interface WatchFiringContext {
  store: SessionWatchStore;
  ports: Pick<SessionWatchPorts, 'now' | 'sendWake' | 'canRead'>;
  lanes: WatchLanes;
  /** A session awaiting its close prune never fires or receives a wake. */
  isClosing(watch: StoredSessionWatch): boolean;
  running(): boolean;
  epoch(): number;
  assertAlive(epoch: number): void;
  commit(watchId: string, next: StoredSessionWatch | undefined, epoch: number): Promise<void>;
  retire(watchId: string): void;
  dropRunSubscription(watchId: string): void;
  background(work: Promise<unknown>, what: string): void;
  isStopped(error: unknown): boolean;
  /** Re-reads a rate-limited chat right before its wake; false when nothing may be sent now. */
  admitQuotaWake(watch: StoredSessionWatch, epoch: number): Promise<boolean>;
  quotaWakeSent(watch: StoredSessionWatch): void;
}

function refusedReceipt(receipt: unknown): boolean {
  if (!receipt || typeof receipt !== 'object') return false;
  const r = receipt as Record<string, unknown>;
  return r.state === 'failed' && !r.queued && !r.submitted && !r.accepted;
}

export class WatchFiring {
  constructor(private readonly ctx: WatchFiringContext) {}

  /** A run or PR watch wakes only while its creator may still read that run or PR. */
  readable(watch: StoredSessionWatch): boolean {
    if (watch.spec.kind !== 'run' && watch.spec.kind !== 'pr') return true;
    const { canRead } = this.ctx.ports;
    if (!canRead) return true;
    return Boolean(watch.requestedBy && canRead(watch.requestedBy));
  }

  /** Lost access ends the watch durably and drops every undelivered wake. */
  async revoke(watch: StoredSessionWatch, epoch: number): Promise<void> {
    const ended = endedWatch(watch, 'cancelled', 'creator lost read access', this.ctx.ports.now());
    await this.ctx.commit(watch.id, ended, epoch);
    this.ctx.retire(watch.id);
  }

  /** Fires a trigger hit; one without a reason only records its patch. */
  async apply(watch: StoredSessionWatch, hit: WatchTriggerHit, epoch: number): Promise<void> {
    if (hit.reason) await this.fire(watch, hit.reason, hit.final, epoch, hit.patch);
    else await this.ctx.commit(watch.id, { ...watch, ...hit.patch }, epoch);
  }

  /**
   * Records the fired state and appends the wake before sending, so a crash can never fire
   * twice and a later tick never replaces an undelivered one. `patch` commits with the wake.
   */
  async fire(
    watch: StoredSessionWatch,
    reason: string,
    final: boolean,
    epoch: number,
    patch: Partial<StoredSessionWatch> = {},
  ): Promise<void> {
    if (this.ctx.isClosing(watch)) return;
    if (!this.readable(watch)) {
      await this.revoke(watch, epoch);
      return;
    }
    const ticks = watch.ticks + 1;
    const now = new Date(this.ctx.ports.now()).toISOString();
    const wake = {
      commandId: `watch-${watch.id}-${ticks}`,
      text: formatNativeSessionWatchWake(watch, reason),
    };
    const fired: StoredSessionWatch = {
      ...watch,
      ...patch,
      ticks,
      lastFiredAt: now,
      lastReason: reason,
      updatedAt: now,
      pendingWakes: [...(watch.pendingWakes ?? []), wake],
      ...this.afterFire(watch, final),
    };
    await this.ctx.commit(watch.id, fired, epoch);
    if (fired.state !== 'active') this.ctx.dropRunSubscription(watch.id);
    await this.deliver(watch.id, epoch);
  }

  private afterFire(watch: StoredSessionWatch, final: boolean): Partial<StoredSessionWatch> {
    if (final)
      return {
        state: watch.spec.kind === 'interval' ? 'expired' : 'fired',
        nextFireAt: undefined,
      };
    if (watch.spec.kind !== 'interval') return {};
    const base = Math.max(Date.parse(watch.nextFireAt ?? '') || 0, this.ctx.ports.now());
    return { nextFireAt: new Date(base + watch.spec.intervalMs).toISOString() };
  }

  /**
   * Delivers pending wakes oldest first. Before each send the engine, session and creator access
   * are checked again; a result is recorded only while the watch still holds that exact wake.
   */
  async deliver(watchId: string, epoch: number): Promise<void> {
    for (;;) {
      this.ctx.assertAlive(epoch);
      const watch = this.ctx.store.get(watchId);
      const wake = watch?.pendingWakes?.[0];
      if (!watch || !wake || this.ctx.isClosing(watch)) return;
      if (!this.readable(watch)) {
        await this.revoke(watch, epoch);
        return;
      }
      const { spec } = watch;
      let receipt: unknown;
      try {
        if (spec.kind === 'quota') {
          if (!(await this.ctx.admitQuotaWake(watch, epoch)) || this.ctx.isClosing(watch)) return;
          this.ctx.assertAlive(epoch);
        }
        receipt = await this.ctx.ports.sendWake(watch.ownerPrincipalId, {
          executionNodeId: watch.executionNodeId,
          sessionId: watch.sessionId,
          commandId: wake.commandId,
          text: wake.text,
          ...(spec.kind === 'quota' ? { expectedLastCommandId: spec.failedCommandId } : {}),
        });
      } catch (error) {
        await this.deliveryFailed(watchId, error, epoch);
        return;
      }
      const current = this.ctx.store.get(watchId);
      if (!current || current.pendingWakes?.[0]?.commandId !== wake.commandId) return;
      if (!(await this.recordDelivery(current, receipt, epoch))) return;
    }
  }

  /** True when delivery may continue with the next pending wake. */
  private async recordDelivery(
    current: StoredSessionWatch,
    receipt: unknown,
    epoch: number,
  ): Promise<boolean> {
    const refused = refusedReceipt(receipt);
    const next = refused
      ? endedWatch(current, 'cancelled', 'session refused the wake', this.ctx.ports.now())
      : {
          ...current,
          pendingWakes: current.pendingWakes?.slice(1),
          ...(current.quota
            ? { quota: { ...current.quota, sentCommandId: current.pendingWakes?.[0]?.commandId } }
            : {}),
        };
    try {
      await this.ctx.commit(current.id, next, epoch);
    } catch (error) {
      if (this.ctx.isStopped(error)) throw error;
      // The wake stays pending on disk; its redelivery reuses the command id the host dedups.
      console.warn(`[session-watches] recording delivery failed for ${current.id}:`, error);
      this.retryLater(current.id);
      return false;
    }
    this.ctx.lanes.clearRetry(current.id);
    if (refused) this.ctx.retire(current.id);
    else if (current.quota) this.ctx.quotaWakeSent(current);
    return !refused;
  }

  private async deliveryFailed(watchId: string, error: unknown, epoch: number): Promise<void> {
    if (this.ctx.isStopped(error)) throw error;
    const code = (error as { code?: unknown }).code;
    const current = this.ctx.store.get(watchId);
    if (current && code === NATIVE_SESSION_COMMAND_SUPERSEDED) {
      const reason = 'a newer message was sent';
      const ended = endedWatch(current, 'cancelled', reason, this.ctx.ports.now());
      await this.ctx.commit(watchId, ended, epoch);
      this.ctx.retire(watchId);
      return;
    }
    if (current && typeof code === 'string' && SESSION_GONE_CODES.has(code)) {
      const ended = endedWatch(current, 'cancelled', 'session is gone', this.ctx.ports.now());
      await this.ctx.commit(watchId, ended, epoch);
      this.ctx.retire(watchId);
      return;
    }
    // Transient: the wake stays persisted and is redelivered with the same command id.
    console.warn(`[session-watches] wake delivery failed for ${watchId}:`, error);
    this.retryLater(watchId);
  }

  /** Redelivers later; each attempt rechecks the engine, the session and the creator's access. */
  retryLater(watchId: string): void {
    if (!this.ctx.running()) return;
    const epoch = this.ctx.epoch();
    this.ctx.lanes.retry(watchId, WAKE_RETRY_MS, () =>
      this.ctx.background(
        this.ctx.lanes.run(watchId, () => this.deliver(watchId, epoch)),
        'wake redelivery',
      ),
    );
  }
}
