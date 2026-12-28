// Quota watches: resume a rate-limited chat once its account takes ordinary use again.
import {
  NATIVE_QUOTA_MAX_OVERDUE_MS,
  NATIVE_QUOTA_RETRY_MS,
  nativeQuotaRecovered,
  nativeQuotaSpentGroup,
  nativeQuotaSpentUntil,
  type NativeSessionQuotaReading,
  type NativeSessionQuotaState,
  type NativeSessionQuotaStop,
  type NativeSessionQuotaWatchSpec,
  type NativeSessionWatch,
  type NormalizedNativeSessionWatchCreate,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { stoppedOnFailedCommand } from '../run-engine/run-monitor/native-quota.js';

import {
  endedWatch,
  type SessionWatchStore,
  type StoredQuotaWatch,
  type StoredSessionWatch,
} from './session-watches-store.js';

export const QUOTA_WAKE_REASON =
  'the usage limit that stopped your last turn has reset; continue where you left off';
/** Session changes arrive in bursts; one look per node and owner covers a burst. */
const OBSERVE_DELAY_MS = 1_000;
/** Looks at a chat whose quota cannot be read, one per sweep, before it is left to the person. */
const MAX_UNREAD_LOOKS = 5;
/** The window length assumed when the provider reports none. */
const DEFAULT_WINDOW_MINUTES = 300;

export interface QuotaWatchPorts {
  /** 0 to 60 seconds, so chats on one account do not wake together. */
  jitterMs(): number;
  states(
    owner: string,
    node: string,
    ids: readonly string[],
  ): Promise<readonly NativeSessionQuotaState[]>;
  read(owner: string, node: string, sessionId: string): Promise<NativeSessionQuotaReading>;
  /** The owner's global setting, off by default. */
  autoResume(owner: string): Promise<boolean>;
  accountRef(node: string, state: NativeSessionQuotaState): string;
  /** The pool the chat's model draws on, for an account that meters models apart. */
  modelGroup(state: NativeSessionQuotaState): string | undefined;
  /** Tells the owner that every retry was refused. */
  notifyStopped(watch: StoredSessionWatch): void;
}

export interface QuotaWatchContext {
  store: SessionWatchStore;
  ports: QuotaWatchPorts | undefined;
  now(): number;
  epoch(): number;
  running(): boolean;
  assertAlive(epoch: number): void;
  lane<T>(watchId: string, work: () => Promise<T>): Promise<T>;
  create(
    owner: string,
    input: NormalizedNativeSessionWatchCreate,
    quota: StoredQuotaWatch,
  ): Promise<{ watch: NativeSessionWatch; created: boolean }>;
  commit(watchId: string, next: StoredSessionWatch | undefined, epoch: number): Promise<void>;
  retire(watchId: string): void;
  schedule(): void;
  background(work: Promise<unknown>, what: string): void;
}

type QuotaWatch = StoredSessionWatch & {
  spec: NativeSessionQuotaWatchSpec;
  quota: StoredQuotaWatch;
};
interface SessionTarget {
  owner: string;
  node: string;
  sessionId: string;
}
interface FoundStop {
  stop: NativeSessionQuotaStop;
  reading: NativeSessionQuotaReading;
  attempt: number;
}

const isQuotaWatch = (watch: StoredSessionWatch | undefined): watch is QuotaWatch =>
  watch?.spec.kind === 'quota' && watch.quota !== undefined;

const stoppedCommand = (state: NativeSessionQuotaState): string | undefined =>
  state.lastCommand &&
  stoppedOnFailedCommand({
    outcome: state.lastCommand.outcome,
    pending: state.pending,
    state: state.state,
  })
    ? state.lastCommand.commandId
    : undefined;

/** Why the chat no longer waits for this reset, whatever its last command says. */
function changedTarget(watch: QuotaWatch, state: NativeSessionQuotaState): string | undefined {
  const { quota } = watch;
  if (state.state === 'closed' || state.state === 'closing') return 'session closed';
  if (state.accountContextId !== quota.accountContextId) return 'account switched';
  if (state.model !== quota.model || state.effort !== quota.effort) return 'model changed';
  return undefined;
}

export class QuotaWatches {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  /** The last failure auto-resume looked at, by chat: one provider read per failure. */
  private readonly examined = new Map<string, string>();
  /** Chats whose quota could not be read yet; the sweep looks again. */
  private readonly unread = new Map<string, { node: string; owner: string; looks: number }>();

  constructor(private readonly ctx: QuotaWatchContext) {}

  stop(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.examined.clear();
    this.unread.clear();
  }

  firstWakeAt(spec: NativeSessionQuotaWatchSpec): string {
    return this.jittered(Math.max(this.ctx.now(), Date.parse(spec.resetsAt)));
  }

  /** The banner's facts, or undefined while the chat is not stopped on a spent account. */
  async stopOf(target: SessionTarget): Promise<NativeSessionQuotaStop | undefined> {
    return (await this.find(target))?.stop;
  }

  /** `automatic`: the global setting armed it, so a failure the person already handled is left. */
  async arm(
    target: SessionTarget,
    failedCommandId: string,
    automatic = false,
  ): Promise<{ watch: NativeSessionWatch; created: boolean } | undefined> {
    const refuse = (message: string): undefined => {
      if (automatic) return undefined;
      throw new GatewayMethodError('INVALID_PARAMS', message);
    };
    const found = await this.find(target);
    if (!found || found.stop.failedCommandId !== failedCommandId)
      return refuse('This chat is no longer stopped on a usage limit');
    const { stop, reading, attempt } = found;
    if (stop.retriesExhausted)
      return refuse(
        'Auto-resume used its 3 retries. It is available again after a completed turn.',
      );
    const { state } = reading;
    if (automatic && !(this.failedInWindow(reading, stop) && this.unhandled(target, stop)))
      return undefined;
    const { retriesExhausted: _none, ...facts } = stop;
    return this.ctx.create(
      target.owner,
      {
        sessionId: target.sessionId,
        executionNodeId: target.node,
        spec: { kind: 'quota', ...facts, attempt },
      },
      {
        accountContextId: state.accountContextId,
        ...(state.model ? { model: state.model } : {}),
        ...(state.effort ? { effort: state.effort } : {}),
        ...(state.lastCompletedCommandId
          ? { completedCommandId: state.lastCompletedCommandId }
          : {}),
      },
    );
  }

  /** Something changed in a session of this owner on this node; looks once per burst. */
  observe(node: string, owner: string): void {
    const key = `${node}\u0000${owner}`;
    if (!this.ctx.ports || !this.ctx.running() || this.timers.has(key)) return;
    const timer = setTimeout(() => {
      this.timers.delete(key);
      this.ctx.background(this.look(node, owner), 'quota check');
    }, OBSERVE_DELAY_MS);
    timer.unref();
    this.timers.set(key, timer);
  }

  /** The fallback for a missed change event. */
  sweep(): void {
    for (const watch of this.active()) this.observe(watch.executionNodeId, watch.ownerPrincipalId);
    for (const { node, owner } of this.unread.values()) this.observe(node, owner);
  }

  /** A fresh account sample arrived for these nodes: an account that recovered early wakes now. */
  async accountSampled(isNode: (node: string) => boolean): Promise<void> {
    const epoch = this.ctx.epoch();
    for (const { id, executionNodeId } of this.active()) {
      if (!isNode(executionNodeId)) continue;
      await this.ctx.lane(id, async () => {
        const watch = this.ctx.store.get(id);
        if (!isQuotaWatch(watch) || watch.state !== 'active' || !watch.nextFireAt) return;
        const reading = await this.read(watch);
        this.ctx.assertAlive(epoch);
        if (await this.endIfMoved(watch, reading.state, epoch)) return;
        if (!nativeQuotaRecovered(reading, watch.spec, this.ctx.now())) return;
        const early = this.jittered(this.ctx.now());
        if (early >= watch.nextFireAt) return;
        await this.ctx.commit(id, { ...watch, nextFireAt: early }, epoch);
        this.ctx.schedule();
      });
    }
  }

  /**
   * The last look before a wake is sent, also on redelivery and after a restart. False: the watch
   * ended or waits for its next try, and nothing may be sent. The host's own guard on the send
   * covers a reply that arrives after this read.
   */
  async admit(stored: StoredSessionWatch, epoch: number): Promise<boolean> {
    if (!isQuotaWatch(stored)) return false;
    const now = this.ctx.now();
    if (now - Date.parse(stored.spec.resetsAt) > NATIVE_QUOTA_MAX_OVERDUE_MS) {
      await this.end(stored, 'expired', 'the reset was more than 24 hours ago', epoch);
      return false;
    }
    const reading = await this.read(stored);
    this.ctx.assertAlive(epoch);
    // The host already took this wake; sending it again only fetches its receipt.
    if (reading.state.lastCommand?.commandId === stored.pendingWakes?.[0]?.commandId) return true;
    if (await this.endIfMoved(stored, reading.state, epoch)) return false;
    if (nativeQuotaRecovered(reading, stored.spec, now)) return true;
    await this.retryOrStop(stored, stored.spec.failedCommandId, reading, epoch);
    return false;
  }

  private jittered(atMs: number): string {
    return new Date(atMs + (this.ctx.ports?.jitterMs() ?? 0)).toISOString();
  }

  private active(): QuotaWatch[] {
    return this.ctx.store
      .all()
      .filter(isQuotaWatch)
      .filter((watch) => watch.state === 'active');
  }

  private ports(): QuotaWatchPorts {
    if (!this.ctx.ports)
      throw new GatewayMethodError('NATIVE_SESSION_WATCHES_UNAVAILABLE', 'Auto-resume is off');
    return this.ctx.ports;
  }

  private read(watch: QuotaWatch): Promise<NativeSessionQuotaReading> {
    return this.ports().read(watch.ownerPrincipalId, watch.executionNodeId, watch.sessionId);
  }

  private watchesOf({ owner, node, sessionId }: SessionTarget): QuotaWatch[] {
    return this.ctx.store
      .forSession(node, sessionId)
      .filter(isQuotaWatch)
      .filter((watch) => watch.ownerPrincipalId === owner);
  }

  private async find(target: SessionTarget): Promise<FoundStop | undefined> {
    const ports = this.ports();
    const reading = await ports.read(target.owner, target.node, target.sessionId);
    const { state } = reading;
    const failedCommandId = stoppedCommand(state);
    if (!failedCommandId) return undefined;
    // No windows and no permission is a failed read, never an account with quota left.
    if (reading.ordinaryUsageAllowed === null && !reading.windows.length)
      throw new GatewayMethodError('NATIVE_SOURCE_UNAVAILABLE', "This chat's quota is unreadable");
    const now = this.ctx.now();
    // Retries belong to the last completed turn, whatever was sent or reset since.
    const sinceCompleted = this.watchesOf(target).filter(
      ({ quota }) => quota.completedCommandId === state.lastCompletedCommandId,
    );
    const gaveUp = sinceCompleted.find(({ quota }) => quota.stopped);
    const group = nativeQuotaSpentGroup(reading.windows, ports.modelGroup(state), now);
    const spentUntil = nativeQuotaSpentUntil(reading, group, now);
    const resetsAt =
      spentUntil ??
      (gaveUp?.spec.failedCommandId === failedCommandId ? gaveUp.spec.resetsAt : undefined);
    if (!resetsAt) return undefined;
    return {
      reading,
      attempt: Math.max(0, ...sinceCompleted.map(({ spec }) => spec.attempt)),
      stop: {
        failedCommandId,
        accountRef: ports.accountRef(target.node, state),
        ...(group ? { group } : {}),
        resetsAt,
        ...(gaveUp ? { retriesExhausted: true } : {}),
      },
    };
  }

  /** An old failure is not blamed on a window that opened after it. */
  private failedInWindow(
    { state, windows }: NativeSessionQuotaReading,
    stop: NativeSessionQuotaStop,
  ): boolean {
    // The account may have been spent by another chat since; the runner's own word settles it.
    if (state.lastCommand?.usageLimited === false || !state.lastTurnStartedAt) return false;
    const spent = windows.find(({ resetsAt }) => resetsAt === stop.resetsAt);
    const minutes = spent?.windowMinutes ?? DEFAULT_WINDOW_MINUTES;
    return Date.parse(state.lastTurnStartedAt) >= Date.parse(stop.resetsAt) - minutes * 60_000;
  }

  /** A cancelled or finished watch for the same failure is the person's answer to it. */
  private unhandled(target: SessionTarget, stop: NativeSessionQuotaStop): boolean {
    return !this.watchesOf(target).some(
      ({ spec }) => spec.failedCommandId === stop.failedCommandId,
    );
  }

  private async look(node: string, owner: string): Promise<void> {
    const epoch = this.ctx.epoch();
    const ports = this.ports();
    const watches = this.active().filter(
      (watch) => watch.executionNodeId === node && watch.ownerPrincipalId === owner,
    );
    const automatic = await ports.autoResume(owner);
    if (!watches.length && !automatic) return;
    const states = await ports.states(
      owner,
      node,
      watches.map(({ sessionId }) => sessionId),
    );
    this.ctx.assertAlive(epoch);
    const bySession = new Map(states.map((state) => [state.sessionId, state]));
    for (const seen of watches) {
      const { id, sessionId } = seen;
      await this.ctx.lane(id, async () => {
        const watch = this.ctx.store.get(id);
        const state = bySession.get(sessionId);
        // Changed since the states were read, by a delivery for one: they no longer compare.
        if (watch && watch !== seen) return this.observe(node, owner);
        // A chat the host does not list is closing or not restored yet; its close prunes it.
        if (state && isQuotaWatch(watch) && watch.state === 'active')
          await this.settle(watch, state, epoch);
      });
    }
    if (automatic) await this.armStopped(node, owner, states);
  }

  private async armStopped(
    node: string,
    owner: string,
    states: readonly NativeSessionQuotaState[],
  ): Promise<void> {
    for (const state of states) {
      const failed = stoppedCommand(state);
      const key = `${node}\u0000${state.sessionId}`;
      if (!failed || this.examined.get(key) === failed) continue;
      this.examined.set(key, failed);
      try {
        await this.arm({ owner, node, sessionId: state.sessionId }, failed, true);
        this.unread.delete(key);
      } catch (error) {
        // One unreadable chat is looked at again by the next sweeps; the others go on.
        const looks = (this.unread.get(key)?.looks ?? 0) + 1;
        if (looks < MAX_UNREAD_LOOKS) {
          this.examined.delete(key);
          this.unread.set(key, { node, owner, looks });
        } else this.unread.delete(key);
        console.warn(`[session-watches] auto-resume check failed for ${state.sessionId}:`, error);
      }
    }
  }

  /** Ends or retries a watch by what became of the chat since it was armed. */
  private async settle(
    watch: QuotaWatch,
    state: NativeSessionQuotaState,
    epoch: number,
  ): Promise<void> {
    const { sentCommandId } = watch.quota;
    const last = state.lastCommand;
    if (!sentCommandId) {
      // A wake being sent may be the newest command before its receipt is recorded.
      if (last?.commandId === watch.pendingWakes?.[0]?.commandId && last) return;
      await this.endIfMoved(watch, state, epoch);
      return;
    }
    const changed = changedTarget(watch, state);
    if (changed) return this.end(watch, 'cancelled', changed, epoch);
    if (last?.commandId !== sentCommandId) return this.end(watch, 'fired', 'resumed', epoch);
    if (!last.outcome) return;
    if (last.outcome !== 'failed') return this.end(watch, 'fired', 'resumed', epoch);
    if (!stoppedCommand(state)) return;
    const reading = await this.read(watch);
    this.ctx.assertAlive(epoch);
    if (nativeQuotaSpentUntil(reading, watch.spec.group, this.ctx.now()))
      return this.retryOrStop(watch, sentCommandId, reading, epoch);
    return this.end(watch, 'fired', 'the resumed turn failed for another reason', epoch);
  }

  private async endIfMoved(
    watch: QuotaWatch,
    state: NativeSessionQuotaState,
    epoch: number,
  ): Promise<boolean> {
    const newer = state.lastCommand?.commandId !== watch.spec.failedCommandId;
    const reason = changedTarget(watch, state) ?? (newer ? 'a newer message was sent' : undefined);
    if (reason) await this.end(watch, 'cancelled', reason, epoch);
    return Boolean(reason);
  }

  private async end(
    watch: QuotaWatch,
    state: 'cancelled' | 'expired' | 'fired',
    reason: string,
    epoch: number,
  ): Promise<void> {
    await this.ctx.commit(watch.id, endedWatch(watch, state, reason, this.ctx.now()), epoch);
    this.ctx.retire(watch.id);
    this.ctx.schedule();
  }

  /** The limit still applies: wait 2, 5, then 15 minutes, then stop and tell the owner. */
  private async retryOrStop(
    watch: QuotaWatch,
    failedCommandId: string,
    reading: NativeSessionQuotaReading,
    epoch: number,
  ): Promise<void> {
    const now = this.ctx.now();
    const { sentCommandId: _sent, ...quota } = watch.quota;
    const resetsAt = nativeQuotaSpentUntil(reading, watch.spec.group, now) ?? watch.spec.resetsAt;
    const spec = { ...watch.spec, failedCommandId, resetsAt };
    const tries = NATIVE_QUOTA_RETRY_MS.length;
    if (watch.spec.attempt >= tries) {
      const reason = `the limit still applied after ${tries} retries`;
      const stopped: StoredSessionWatch = {
        ...endedWatch({ ...watch, spec }, 'expired', reason, now),
        quota: { ...quota, stopped: true },
      };
      await this.ctx.commit(watch.id, stopped, epoch);
      this.ctx.retire(watch.id);
      this.ports().notifyStopped(stopped);
      return;
    }
    const attempt = watch.spec.attempt + 1;
    const { pendingWakes: _refused, ...rest } = watch;
    await this.ctx.commit(
      watch.id,
      {
        ...rest,
        spec: { ...spec, attempt },
        quota,
        nextFireAt: new Date(now + NATIVE_QUOTA_RETRY_MS[attempt - 1]!).toISOString(),
        lastReason: `the limit still applies; retry ${attempt} of ${tries}`,
        updatedAt: new Date(now).toISOString(),
      },
      epoch,
    );
    this.ctx.schedule();
  }
}
