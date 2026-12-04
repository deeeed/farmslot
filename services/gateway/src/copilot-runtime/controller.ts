import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import os from 'node:os';

import {
  type NativeSessionClient,
  observeExistingNativeHost,
} from '@farmslot/agent-runtime/native';
import {
  type CopilotArtifactsGetParams,
  type CopilotArtifactsGetResult,
  type CopilotArtifactsListParams,
  type CopilotArtifactsListResult,
  type CopilotArtifactsRegisterParams,
  type CopilotArtifactsRegisterResult,
  type CopilotCheckoutIdentity,
  type CopilotConfigureParams,
  type CopilotConfigureResult,
  type CopilotDelivery,
  type CopilotMemoryAppendParams,
  type CopilotMemoryAppendResult,
  type CopilotMemoryGetResult,
  type CopilotMemorySetParams,
  type CopilotMemorySetResult,
  type CopilotRuntimeSession,
  type CopilotSoulGetResult,
  type CopilotSoulSetParams,
  type CopilotSoulSetResult,
  type CopilotStartParams,
  type CopilotStartResult,
  type CopilotStatusResult,
  type CopilotStopParams,
  type CopilotStopResult,
  type CopilotWorkloadSnapshot,
  DEFAULT_COPILOT_HYGIENE_POLICY,
  Events,
  type NativeCommandObservation,
  type NativeCommandReceipt,
  type NativeSessionEvent,
  type NativeSessionInfo,
  type NativeSessionRequester,
} from '@farmslot/protocol';
import {
  type NativeContextFillMetrics,
  resolveNativeSessionContextFill,
} from '@farmslot/protocol/client-cache';

import { getActiveResources } from '../fleet/resource-manager.js';
import { getCachedFleet } from '../fleet/state.js';
import { onNativeSessionChange } from '../resources/native-session-changes.js';
import { resourceRevisions } from '../resources/revisions.js';
import { workspaceObservations, workspaceSourceId } from '../resources/workspace-observations.js';
import { nativeSessionManager } from '../runners/native/manager.js';
import { resolveTrustedNativeExecutable } from '../runners/native/node.js';
import { getAllRuns } from '../runs/store.js';
import { requireGenerationZeroOwner } from '../security/native-node.js';
import { currentSessionOriginator } from '../security/work-originator.js';

import { CopilotArtifactsStore, type LinkRunHtmlReportInput } from './artifacts-store.js';
import {
  assertDangerousConfirmation,
  COPILOT_DANGEROUS_TYPED_PHRASE,
  dangerousLaunchBinding,
  isMatchingDangerousConfirmation,
} from './authorization.js';
import { buildLiveCopilotBootstrapBrief } from './bootstrap-brief.js';
import { buildCopilotHandoverMarkdown, writeCopilotHandover } from './handover.js';
import {
  COPILOT_TMUX_SESSION,
  copilotCliEnvironment,
  type CopilotProviderProbe,
  type CopilotTmuxAdapter,
  envCopilotAutostartEnabled,
  envCopilotSafetyTier,
  envCopilotUnavailablePolicy,
  localCopilotTmuxAdapter,
  probeCopilotProvider,
  resolveCopilotFallbacks,
  resolveCopilotHygienePolicy,
  resolveCopilotPreset,
  resolveCopilotRunner,
  resolveOperatorCheckout,
  validateCopilotHygienePolicyUpdate,
  validateCopilotSafetyTier,
  validateCopilotUnavailablePolicy,
} from './launcher.js';
import { inspectCopilotCheckout } from './live-fix-policy.js';
import { appendCopilotMemory, readCopilotMemory, writeCopilotMemory } from './memory.js';
import { buildCopilotWorkloadSnapshot, type WorkloadResourceInput } from './resource-policy.js';
import {
  type CopilotAuditRecord,
  CopilotRuntimeStore,
  type PersistedCopilotRuntime,
  type PersistedPendingRollover,
} from './session-store.js';
import { readCopilotSoul, writeCopilotSoul } from './soul.js';

type Emit = (event: string, payload: unknown) => void;
type CopilotNative = Pick<
  NativeSessionClient,
  'ensure' | 'inspect' | 'commandStatus' | 'send' | 'close'
> & {
  read?: NativeSessionClient['read'];
};
const RECONCILE_MS = 5_000;
/** Snapshot attempts an action makes while checkout writes keep superseding them. */
const ACTION_STATUS_TRIES = 3;
/** Sliding window for bounding automatic host-restart disconnect recoveries. */
const AUTO_RECOVERY_WINDOW_MS = 5 * 60 * 1000;
/** Maximum consecutive automatic disconnect recoveries allowed within AUTO_RECOVERY_WINDOW_MS. */
const MAX_AUTO_RECOVERIES_IN_WINDOW = 2;
/** Default backoff delays (ms) between automatic disconnect recovery attempts. */
const DEFAULT_AUTO_RECOVERY_BACKOFF_MS: readonly number[] = [0, 5_000];
/** Default background interval (ms) for checking session age/idle/context rollover policy. */
const DEFAULT_HYGIENE_CHECK_INTERVAL_MS = 60_000;
/** Cooldown (ms) after a failed automatic rollover before retrying. */
const AUTO_ROLLOVER_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_OBSERVED_RECENT_EVENTS = 200;
const MAX_HYGIENE_READ_PAGES = 10;
const MAX_HANDOVER_READ_PAGES = 50;

export interface CopilotHygieneCheckResult {
  action: 'none' | 'deferred-active-turn' | 'compacted' | 'rolled-over';
  reason?: string;
}
function dangerousAutostartEnabled(): boolean {
  return process.env.FARMSLOT_COPILOT_DANGEROUS_AUTOSTART === COPILOT_DANGEROUS_TYPED_PHRASE;
}
function initialAutostartEnabled(): boolean {
  return dangerousAutostartEnabled() || envCopilotAutostartEnabled();
}
function initialSafetyTier(): 'dangerous' | 'sandboxed' {
  const fromEnv = envCopilotSafetyTier();
  if (fromEnv) return fromEnv;
  if (dangerousAutostartEnabled() || envCopilotAutostartEnabled()) return 'dangerous';
  return 'sandboxed';
}
function configuredOwner(): string {
  const owner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID?.trim();
  if (!owner) throw new Error('Configure the gateway native owner before starting the Co-Pilot');
  requireGenerationZeroOwner(owner);
  return owner;
}
export interface CopilotRuntimeControllerOptions {
  store?: CopilotRuntimeStore;
  artifactsStore?: CopilotArtifactsStore;
  /** Legacy detection and explicit stop only. Never launches or reads a TUI. */
  tmux?: Pick<CopilotTmuxAdapter, 'listCandidates' | 'kill'>;
  native?: CopilotNative;
  owner?: () => string;
  checkout?: string;
  emit?: Emit;
  now?: () => Date;
  inspectCheckout?: typeof inspectCopilotCheckout;
  observeCheckout?: (checkout: string) => Promise<() => Promise<void>>;
  buildBootstrap?: typeof buildLiveCopilotBootstrapBrief;
  workload?: (copilotRunning: boolean) => CopilotWorkloadSnapshot;
  observeNative?: (owner: string, changed: () => void) => () => void;
  probeProvider?: CopilotProviderProbe;
  /** Backoff delays (ms) for bounded reconnecting -> stopped auto-recovery attempts. */
  autoRecoveryBackoffMs?: readonly number[];
  /** Periodic session hygiene evaluation interval (ms); set 0 to disable the background timer. */
  hygieneCheckIntervalMs?: number;
}

/** Singleton launch policy only. The native host is the sole conversation writer. */
export class CopilotRuntimeController {
  private readonly store: CopilotRuntimeStore;
  private readonly artifactsStore: CopilotArtifactsStore;
  private readonly tmux: Pick<CopilotTmuxAdapter, 'listCandidates' | 'kill'>;
  private readonly native: CopilotNative;
  private readonly owner: () => string;
  private readonly checkout: string;
  private readonly emit: Emit;
  private readonly now: () => Date;
  private readonly inspectCheckout: typeof inspectCopilotCheckout;
  private readonly observeCheckout: NonNullable<CopilotRuntimeControllerOptions['observeCheckout']>;
  private readonly buildBootstrap: typeof buildLiveCopilotBootstrapBrief;
  private readonly probeProvider: CopilotProviderProbe;
  private readonly workloadOverride?: CopilotRuntimeControllerOptions['workload'];
  private readonly autoRecoveryBackoffMs: readonly number[];
  private readonly hygieneCheckIntervalMs: number;
  private persisted: PersistedCopilotRuntime | null = null;
  private committed?: CopilotRuntimeSession;
  private readonly observeNative: NonNullable<CopilotRuntimeControllerOptions['observeNative']>;
  private stopNative?: () => void;
  private watchedOwner?: string;
  private reconciling?: Promise<void>;
  private reconcileAgain = false;
  private backgroundFailure?: Error;
  private disposed = false;
  private initialized = false;
  private initializing?: Promise<void>;
  private publishedSession?: string;
  private startPromise?: Promise<CopilotStartResult>;
  private checkedAt = -Infinity;
  private legacyOwned = false;
  private legacyCandidates: string[] = [];
  private stopSequence = 0;
  private bootstrapQueue: Promise<void> = Promise.resolve();
  private operatorStopped = false;
  private autoRecoveryTimestamps: number[] = [];
  private autoRecoveryTimer?: ReturnType<typeof setTimeout>;
  private hygieneTimer?: ReturnType<typeof setTimeout>;
  private hygieneChecking?: Promise<CopilotHygieneCheckResult>;
  private backgroundArtifactPolling?: Promise<void>;
  private backgroundArtifactPollAgain = false;
  private sessionPollQueue: Promise<void> = Promise.resolve();
  private rollingOver = false;
  private lastAutoRolloverFailureMs = -Infinity;
  private observedSessionId?: string;
  private observedCursor = 0;
  private observedLastActivityMs?: number;
  private observedContextFill: NativeContextFillMetrics | null = null;
  private observedRecentEvents: NativeSessionEvent[] = [];
  private observedEventsTruncated = false;
  private observedActiveAssistantSegment: {
    generation?: string;
    commandId?: string;
    firstSequence: number;
    text: string;
    lastAt: string;
  } | null = null;
  private observedToolIdentities = new Set<string>();
  private observedPlanIdentities = new Set<string>();
  private pendingHardRollover = false;
  private hardCompactionAttemptedForSessionId?: string;

  private enqueueBootstrapWrite<T>(task: () => Promise<T>): Promise<T> {
    const next = this.bootstrapQueue.then(task, task);
    this.bootstrapQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  constructor(options: CopilotRuntimeControllerOptions = {}) {
    this.store = options.store ?? new CopilotRuntimeStore();
    this.artifactsStore =
      options.artifactsStore ??
      CopilotArtifactsStore.forRuntimeStore(this.store, {
        checkoutDir: () => this.checkout,
        now: options.now,
      });
    this.tmux = options.tmux ?? localCopilotTmuxAdapter;
    this.native = options.native ?? nativeSessionManager;
    this.owner = options.owner ?? configuredOwner;
    this.checkout = options.checkout ?? resolveOperatorCheckout();
    this.emit = options.emit ?? (() => undefined);
    this.now = options.now ?? (() => new Date());
    this.inspectCheckout = options.inspectCheckout ?? inspectCopilotCheckout;
    this.observeCheckout =
      options.observeCheckout ??
      (async (checkout) => {
        const root = await realpath(checkout);
        return workspaceObservations.capture({
          root,
          sourceId: workspaceSourceId('local', root),
          keys: [{ family: 'copilot', ownerId: 'gateway-copilot' }],
          current: async () => this.checkout === checkout && (await realpath(checkout)) === root,
        });
      });
    this.buildBootstrap = options.buildBootstrap ?? buildLiveCopilotBootstrapBrief;
    this.probeProvider = options.probeProvider ?? probeCopilotProvider;
    this.workloadOverride = options.workload;
    this.observeNative =
      options.observeNative ?? ((owner, changed) => onNativeSessionChange('local', owner, changed));
    this.autoRecoveryBackoffMs = options.autoRecoveryBackoffMs ?? DEFAULT_AUTO_RECOVERY_BACKOFF_MS;
    this.hygieneCheckIntervalMs =
      options.hygieneCheckIntervalMs ?? DEFAULT_HYGIENE_CHECK_INTERVAL_MS;
  }
  currentSession(): CopilotRuntimeSession | null {
    return this.committed ?? null;
  }

  initialize(): Promise<void> {
    if (this.initialized) return Promise.resolve();
    return (this.initializing ??= this.initializeOnce().finally(() => {
      this.initializing = undefined;
    }));
  }
  private async initializeOnce(): Promise<void> {
    await this.store.ensure();
    this.persisted = await this.store.load();
    this.operatorStopped = this.persisted?.operatorStopped === true;
    this.committed = this.persisted ? structuredClone(this.persisted.session) : undefined;
    if (this.persisted?.nativeOwnerPrincipalId && this.persisted.session.nativeSession)
      this.watchNative(this.persisted.nativeOwnerPrincipalId);
    this.legacyOwned = Boolean(
      this.persisted &&
      !this.persisted.session.nativeSession &&
      ['starting', 'running', 'reconnecting'].includes(this.persisted.session.status),
    );
    await this.reconcile();
    this.initialized = true;
    this.scheduleNextHygieneDeadline();
    const pendingRollover = this.persisted?.pendingRollover;
    if (pendingRollover && this.persisted) {
      const currentId = this.persisted.session.nativeSession?.sessionId;
      const isReservedSuccessor =
        currentId === pendingRollover.successorSessionId &&
        this.persisted.session.status === 'reconnecting';
      if (
        this.persisted.session.status === 'running' &&
        currentId === pendingRollover.fromSessionId
      ) {
        // Crash occurred before the retiring session was actually closed; clear stale intent.
        delete this.persisted.pendingRollover;
        await this.persist();
      } else if (
        !this.operatorStopped &&
        !this.legacyCandidates.length &&
        (['stopped', 'failed'].includes(this.persisted.session.status) || isReservedSuccessor)
      ) {
        // Complete the specific admitted rollover that was interrupted mid-flight, even with autostart off.
        void this.startWithPolicy(
          {
            mode: 'rotate',
            reason: pendingRollover.reason,
            ...(pendingRollover.runner ? { runner: pendingRollover.runner } : {}),
            ...(pendingRollover.model ? { model: pendingRollover.model } : {}),
            ...(pendingRollover.effort ? { effort: pendingRollover.effort } : {}),
          },
          true,
          () => {},
          pendingRollover,
        ).catch((error) => this.backgroundFailed(error));
        return;
      }
    }
    const shouldAutostart =
      (this.persisted?.session.autostart ?? initialAutostartEnabled()) &&
      !this.legacyCandidates.length &&
      (!this.persisted || ['stopped', 'failed'].includes(this.persisted.session.status));
    if (shouldAutostart) {
      // Preserves explicitly configured opt-in autostart (or env autostart). Reading a page never sets autostart.
      void this.startWithPolicy({}, true).catch((error) => this.backgroundFailed(error));
    }
  }
  async status(): Promise<CopilotStatusResult> {
    await this.initialize();
    if (this.backgroundFailure) {
      if (this.persisted) {
        this.persisted.session.status = 'failed';
        this.persisted.session.terminalReason = this.backgroundFailure.message;
        await this.persist();
        this.emitRuntime();
      }
      this.backgroundFailure = undefined;
    }
    await this.reconcile();
    const confirm = await this.observeCheckout(this.checkout);
    const checkout = await this.inspectCheckout(this.checkout);
    if (!this.persisted) {
      const { runner, model, effort } = resolveCopilotRunner();
      const now = this.timestamp();
      this.persisted = {
        schemaVersion: 1,
        session: {
          runtimeId: 'gateway-copilot',
          status: this.legacyCandidates.length ? 'ambiguous' : 'stopped',
          runner,
          model,
          effort,
          autostart: initialAutostartEnabled(),
          safetyTier: initialSafetyTier(),
          autostartSafetyTier: initialSafetyTier(),
          unavailablePolicy: envCopilotUnavailablePolicy(),
          ...DEFAULT_COPILOT_HYGIENE_POLICY,
          checkout,
          workload: this.workload(false),
          lastDelivery: this.idleDelivery(now),
          updatedAt: now,
          terminalReason: this.legacyCandidates.length ? this.legacyReason() : 'not-started',
          dangerousLaunch: dangerousLaunchBinding({ checkout, runner, model, effort }),
        },
      };
    } else {
      const session = this.persisted.session;
      session.workload = this.workload(session.status === 'running');
      if (session.status === 'stopped' && session.effort === undefined)
        session.effort = resolveCopilotRunner({
          runner: session.runner,
          model: session.model,
        }).effort;
      await this.applyCheckout(session, checkout);
    }
    await this.persist();
    try {
      await confirm();
    } catch (error) {
      // The checkout watch fires on any write under the checkout: gateway runtime files, ignored
      // paths, an untracked file growing. Only a different branch, head or dirty-path list
      // supersedes this snapshot; otherwise it still describes the checkout.
      if (!isObservationChanged(error)) throw error;
      const current = await this.inspectCheckout(this.checkout);
      if (!sameCheckout(checkout, current)) {
        // Keep what the checkout now is; an action's retry reads it again under a new watch.
        await this.applyCheckout(this.persisted.session, current);
        await this.persist();
        throw error;
      }
    }
    return { session: this.persisted.session };
  }
  /** Record a checkout snapshot, its dangerous-launch binding, and any branch or head move. */
  private async applyCheckout(
    session: CopilotRuntimeSession,
    checkout: CopilotCheckoutIdentity,
  ): Promise<void> {
    const previous = session.checkout;
    session.checkout = checkout;
    session.dangerousLaunch = dangerousLaunchBinding({
      checkout,
      runner: session.runner,
      model: session.model,
      effort: session.effort,
    });
    session.updatedAt = this.timestamp();
    if (previous.head !== checkout.head || previous.branch !== checkout.branch)
      await this.audit('checkout-transition', {
        from: { branch: previous.branch, head: previous.head },
        to: { branch: checkout.branch, head: checkout.head },
      });
  }
  /**
   * An action starts from a whole checkout snapshot. A write to the checkout during the snapshot
   * supersedes it (the change is already published), so take the snapshot again.
   */
  private async actionStatus(): Promise<CopilotStatusResult> {
    for (let tries = 1; ; tries++) {
      try {
        return await this.status();
      } catch (error) {
        if (!isObservationChanged(error) || tries >= ACTION_STATUS_TRIES) throw error;
      }
    }
  }
  async configure(
    params: CopilotConfigureParams,
    authorize: () => void = () => {},
  ): Promise<CopilotConfigureResult> {
    const { session } = await this.actionStatus();
    const presetResolved = params.preset ? resolveCopilotPreset(params.preset) : undefined;
    const requestedRunner = params.runner ?? presetResolved?.runner ?? session.runner;
    const { runner, model, effort } = resolveCopilotRunner({
      runner: requestedRunner,
      model:
        params.model ??
        presetResolved?.model ??
        (requestedRunner === session.runner ? session.model : undefined),
      effort:
        params.effort ??
        presetResolved?.effort ??
        (requestedRunner === session.runner ? session.effort : undefined),
    });
    const nextAutostart = params.autostart ?? session.autostart;
    // Keep autostartSafetyTier isolated from one-off manual starts and require explicit safetyTier
    // consent rather than silently escalating legacy `{ autostart: true }` callers.
    const nextAutostartSafetyTier =
      params.safetyTier !== undefined
        ? validateCopilotSafetyTier(params.safetyTier)
        : (session.autostartSafetyTier ??
          (dangerousAutostartEnabled() ? 'dangerous' : 'sandboxed'));
    const nextUnavailablePolicy =
      params.unavailablePolicy !== undefined
        ? validateCopilotUnavailablePolicy(params.unavailablePolicy)
        : (session.unavailablePolicy ?? envCopilotUnavailablePolicy());
    const nextFallbacks =
      params.fallbacks !== undefined
        ? resolveCopilotFallbacks(params.fallbacks)
        : session.fallbacks;
    const nextHygiene = validateCopilotHygienePolicyUpdate(
      resolveCopilotHygienePolicy(session),
      params,
    );
    authorize();
    if (
      (['starting', 'running', 'reconnecting', 'stopping'].includes(session.status) ||
        (session.nativeSession &&
          this.persisted?.stoppedNativeSessionId !== session.nativeSession.sessionId)) &&
      (runner !== session.runner || model !== session.model || effort !== session.effort)
    )
      throw new Error('Stop the Co-Pilot runtime before changing its runner, model or effort');
    Object.assign(session, {
      runner,
      model,
      effort,
      autostart: nextAutostart,
      autostartSafetyTier: nextAutostartSafetyTier,
      unavailablePolicy: nextUnavailablePolicy,
      ...nextHygiene,
      ...(nextFallbacks !== undefined ? { fallbacks: nextFallbacks } : {}),
      dangerousLaunch: dangerousLaunchBinding({
        checkout: session.checkout,
        runner,
        model,
        effort,
      }),
      updatedAt: this.timestamp(),
    });
    if (nextAutostartSafetyTier !== 'dangerous' && this.persisted) {
      delete this.persisted.approvedDangerousConfirmation;
      delete this.persisted.approvedDangerousDirtyPaths;
    }
    await this.persist();
    await this.audit('configure', {
      ...(params.preset ? { preset: params.preset } : {}),
      runner,
      model,
      effort,
      autostart: session.autostart,
      autostartSafetyTier: session.autostartSafetyTier,
      unavailablePolicy: session.unavailablePolicy,
      ...nextHygiene,
      ...(session.fallbacks ? { fallbacks: session.fallbacks } : {}),
    });
    this.scheduleNextHygieneDeadline();
    this.emitRuntime();
    return { session };
  }
  start(
    params: CopilotStartParams = {},
    authorize: () => void = () => {},
  ): Promise<CopilotStartResult> {
    if (this.disposed) throw new Error('Co-Pilot controller is closed');
    authorize();
    return this.startWithPolicy(params, false, authorize);
  }
  private startWithPolicy(
    params: CopilotStartParams,
    localAutostart: boolean,
    authorize: () => void = () => {},
    resumePendingRollover?: PersistedPendingRollover,
  ): Promise<CopilotStartResult> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startOnce(params, localAutostart, authorize, resumePendingRollover)
      .catch(async (error) => {
        if (this.disposed) throw error;
        if (this.persisted?.session.status === 'starting') {
          this.persisted.session.status = 'failed';
          this.persisted.session.terminalReason = `launch failed: ${(error as Error).message}`;
          await this.persist();
          this.emitRuntime();
        }
        throw error;
      })
      .finally(() => {
        this.startPromise = undefined;
      });
    return this.startPromise;
  }
  private async startOnce(
    params: CopilotStartParams,
    localAutostart: boolean,
    authorize: () => void,
    resumePendingRollover?: PersistedPendingRollover,
  ): Promise<CopilotStartResult> {
    const isRotate = params.mode === 'rotate';
    const rolloverReason =
      resumePendingRollover?.reason ?? (params.reason?.trim() || 'operator-requested');
    const { session } = await this.actionStatus();
    this.legacyCandidates = await this.tmux.listCandidates(COPILOT_TMUX_SESSION);
    if (this.legacyCandidates.length) throw new Error(this.legacyReason());
    const owner = this.owner();
    let continuation: NativeSessionInfo | undefined;
    let rotateFrom:
      | {
          id: string;
          active: boolean;
          pendingRequests: NativeSessionEvent[];
          commands: NativeCommandReceipt[];
        }
      | undefined;
    if (session.status === 'stopping') throw new Error('Wait for the original Co-Pilot to stop');
    if (session.nativeSession) {
      const id = session.nativeSession.sessionId;
      const stopped = this.persisted!.stoppedNativeSessionId === id;
      if (this.persisted!.nativeOwnerPrincipalId !== owner && !stopped)
        throw new Error('Stop the original-owner Co-Pilot before changing its native owner');
      if (
        stopped &&
        (await this.retiredNativeResumed(this.persisted!.nativeOwnerPrincipalId ?? owner, id))
      ) {
        session.status = 'failed';
        session.terminalReason = this.resumedReason();
        await this.persist();
        this.emitRuntime();
        throw new Error(session.terminalReason);
      }
      if (isRotate) {
        if (
          resumePendingRollover &&
          ((stopped && id === resumePendingRollover.fromSessionId) ||
            (!stopped && id === resumePendingRollover.successorSessionId))
        ) {
          // Resuming an interrupted rollover (either after closing the old session or after
          // reserving the successor UUID before ensure/bootstrap acceptance).
          this.persisted!.pendingNativeSessionId = resumePendingRollover.successorSessionId;
          session.previousSessionId = resumePendingRollover.fromSessionId;
          session.lastRolledOverAt = resumePendingRollover.rolledOverAt;
          session.rolloverReason = resumePendingRollover.reason;
          if (!stopped && id === resumePendingRollover.successorSessionId) {
            let observed: NativeCommandObservation | undefined;
            try {
              observed = await this.native.commandStatus(owner, id, `copilot-bootstrap:${id}`);
            } catch (error) {
              if (!isNotFoundError(error)) throw error;
            }
            if (observed) {
              this.assertNative(observed.session, owner, id);
              if (['closed', 'failed'].includes(observed.session.state)) {
                if (observed.session.processPid && !observed.session.processStopped)
                  throw new Error(
                    'Stop the original native process before starting another Co-Pilot',
                  );
                this.persisted!.stoppedNativeSessionId = id;
                delete this.persisted!.pendingNativeSessionId;
              } else if (observed.receipt) {
                observed = observed.receipt.accepted
                  ? observed
                  : await this.native.commandStatus(owner, id, `copilot-bootstrap:${id}`, true);
                this.applyCommandObservation(observed);
                if (session.status === 'running') {
                  delete this.persisted!.pendingRollover;
                  session.reconnectedAt = this.timestamp();
                }
                await this.persist();
                this.emitRuntime();
                if (session.status !== 'running')
                  throw new Error(
                    'Co-Pilot bootstrap acceptance is unconfirmed; inspect its native receipt',
                  );
                this.scheduleNextHygieneDeadline();
                return {
                  session,
                  nativeSession: observed.session,
                  reused: true,
                  reconnected: true,
                  rotated: true,
                };
              } else {
                continuation = observed.session;
              }
            }
          }
        } else if (stopped) {
          rotateFrom = { id, active: false, pendingRequests: [], commands: [] };
        } else {
          const snapshot = await this.inspectOrPollSession(owner, id, MAX_HANDOVER_READ_PAGES);
          if (snapshot) {
            this.assertNative(snapshot.session, owner, id);
            if (['closed', 'failed'].includes(snapshot.session.state)) {
              if (snapshot.session.processPid && !snapshot.session.processStopped)
                throw new Error(
                  'Stop the original native process before starting another Co-Pilot',
                );
              this.persisted!.stoppedNativeSessionId = id;
              delete this.persisted!.pendingNativeSessionId;
              session.status = 'stopped';
              await this.persist();
              rotateFrom = {
                id,
                active: false,
                pendingRequests: snapshot.pendingRequests,
                commands: snapshot.commands,
              };
            } else {
              if (
                isActiveNativeTurn(snapshot.session, snapshot.pendingRequests, snapshot.commands)
              ) {
                throw new Error(
                  'Cannot rotate Co-Pilot while a turn is active; wait for it to finish or stop first',
                );
              }
              rotateFrom = {
                id,
                active: true,
                pendingRequests: snapshot.pendingRequests,
                commands: snapshot.commands,
              };
            }
          } else {
            rotateFrom = { id, active: false, pendingRequests: [], commands: [] };
          }
        }
      } else if (!stopped) {
        let observed: NativeCommandObservation | undefined;
        try {
          observed = await this.native.commandStatus(owner, id, `copilot-bootstrap:${id}`);
        } catch (error) {
          if (!isNotFoundError(error)) throw error;
        }
        if (observed) {
          this.assertNative(observed.session, owner, id);
          if (['closed', 'failed'].includes(observed.session.state)) {
            if (observed.session.processPid && !observed.session.processStopped)
              throw new Error('Stop the original native process before starting another Co-Pilot');
            this.persisted!.stoppedNativeSessionId = id;
            delete this.persisted!.pendingNativeSessionId;
            session.status = 'stopped';
            await this.persist();
          } else if (observed.receipt) {
            authorize();
            observed = observed.receipt.accepted
              ? observed
              : await this.native.commandStatus(owner, id, `copilot-bootstrap:${id}`, true);
            this.applyCommandObservation(observed);
            await this.persist();
            this.emitRuntime();
            if (session.status !== 'running')
              throw new Error(
                'Co-Pilot bootstrap acceptance is unconfirmed; inspect its native receipt',
              );
            session.reconnectedAt = this.timestamp();
            await this.persist();
            this.emitRuntime();
            return { session, nativeSession: observed.session, reused: true, reconnected: true };
          } else {
            continuation = observed.session;
            this.persisted!.pendingNativeSessionId = id;
          }
        }
      }
    }
    const startStopSeq = this.stopSequence;
    const configuredRunner = continuation ? session.runner : (params.runner ?? session.runner);
    const primary = resolveCopilotRunner({
      runner: configuredRunner,
      model: continuation
        ? session.model
        : (params.model ?? (configuredRunner === session.runner ? session.model : undefined)),
      effort: continuation
        ? session.effort
        : (params.effort ?? (configuredRunner === session.runner ? session.effort : undefined)),
    });
    const autostartTier =
      session.autostartSafetyTier ?? (dangerousAutostartEnabled() ? 'dangerous' : 'sandboxed');
    if (params.safetyTier === 'full-auto' || (localAutostart && autostartTier === 'full-auto'))
      throw new Error('Co-Pilot supports sandboxed or explicitly confirmed dangerous starts');

    // Preflight local/self-hosted providers (e.g. Sparks DeepSeek) before creating a native session.
    // On unavailability, either skip startup cleanly or walk the configured fallback list.
    let effective =
      continuation && session.activeFallback
        ? resolveCopilotRunner(session.activeFallback)
        : primary;
    let activeFallback: { runner: string; model: string; effort?: string } | undefined =
      continuation ? session.activeFallback : undefined;
    const unavailablePolicy = session.unavailablePolicy ?? envCopilotUnavailablePolicy();
    if (!continuation) {
      const checkedAt = this.timestamp();
      const probe = await this.probeProvider({ runner: primary.runner, model: primary.model });
      if (this.disposed || this.stopSequence !== startStopSeq)
        throw new Error('Co-Pilot start was stopped');
      if (probe.reachable) {
        session.providerStatus = { reachable: true, checkedAt };
        activeFallback = undefined;
      } else {
        session.providerStatus = { reachable: false, reason: probe.reason, checkedAt };
        if (unavailablePolicy === 'fallback' && session.fallbacks?.length) {
          for (const candidate of session.fallbacks) {
            const resolved = resolveCopilotRunner(candidate);
            const fallbackProbe = await this.probeProvider({
              runner: resolved.runner,
              model: resolved.model,
            });
            if (this.disposed || this.stopSequence !== startStopSeq)
              throw new Error('Co-Pilot start was stopped');
            if (fallbackProbe.reachable) {
              effective = resolved;
              activeFallback = resolved;
              break;
            }
          }
        }
        if (!activeFallback) {
          if (localAutostart && !(isRotate && rotateFrom?.active)) {
            delete session.activeFallback;
            session.status = 'stopped';
            session.terminalReason = `provider-unavailable: ${probe.reason ?? 'target unreachable'}`;
            session.updatedAt = checkedAt;
            await this.persist();
            await this.audit('start', {
              runner: primary.runner,
              model: primary.model,
              skipped: true,
              reason: session.terminalReason,
            });
            this.emitRuntime();
            return { session, reused: false, reconnected: false };
          }
          throw new Error(
            `Co-Pilot provider unavailable (${primary.runner}/${primary.model}): ${probe.reason ?? 'target unreachable'}`,
          );
        }
      }
    }
    const { runner, model, effort } = effective;
    const effectiveBinding = dangerousLaunchBinding({
      checkout: session.checkout,
      runner,
      model,
      effort,
    });
    let preservedDangerous = false;
    const checkReusableDangerousApproval = async () => {
      if (
        !isMatchingDangerousConfirmation(
          effectiveBinding,
          this.persisted?.approvedDangerousConfirmation,
        ) ||
        !sameDirtyPaths(session.checkout.dirtyPaths, this.persisted?.approvedDangerousDirtyPaths)
      ) {
        return false;
      }
      // Revalidate the live checkout after async provider probing so a mid-probe branch, HEAD,
      // or dirty-path mutation can never inherit a prior dangerous-launch approval.
      const liveCheckout = await this.inspectCheckout(this.checkout);
      return sameCheckout(session.checkout, liveCheckout);
    };
    if (
      !continuation &&
      !localAutostart &&
      params.safetyTier === undefined &&
      session.autostartSafetyTier === 'dangerous'
    ) {
      preservedDangerous = await checkReusableDangerousApproval();
    }
    let safetyTier: 'sandboxed' | 'dangerous' | 'full-auto';
    if (continuation) {
      safetyTier = session.safetyTier;
    } else if (isRotate && localAutostart) {
      // Automatic rollover NEVER escalates a sandboxed session, and revalidates dangerous approval
      // against the effective target (including fallbacks) and fresh live checkout.
      const priorTier = resumePendingRollover?.safetyTier ?? session.safetyTier;
      if (priorTier !== 'dangerous') {
        safetyTier = 'sandboxed';
      } else if (autostartTier === 'dangerous') {
        safetyTier = 'dangerous';
      } else {
        safetyTier = (await checkReusableDangerousApproval()) ? 'dangerous' : 'sandboxed';
      }
    } else {
      safetyTier =
        params.safetyTier ??
        (localAutostart ? autostartTier : preservedDangerous ? 'dangerous' : 'sandboxed');
    }
    if (safetyTier === 'full-auto')
      throw new Error('Co-Pilot supports sandboxed or explicitly confirmed dangerous starts');
    // Bind manual dangerous confirmation strictly to the runner/model that will actually launch.
    if (safetyTier === 'dangerous' && !localAutostart && !continuation && !preservedDangerous)
      assertDangerousConfirmation(effectiveBinding, params.confirmation);
    if (this.disposed || this.stopSequence !== startStopSeq)
      throw new Error('Co-Pilot start was stopped');
    // Recheck caller authority after async provider preflight before persisting launch state.
    authorize();
    if (isRotate && rotateFrom) {
      const successorSessionId = randomUUID();
      await this.retireSessionForRollover({
        owner,
        previousSessionId: rotateFrom.id,
        successorSessionId,
        wasActive: rotateFrom.active,
        rolloverReason,
        safetyTier,
        runner: primary.runner,
        model: primary.model,
        effort: primary.effort,
        localAutostart,
        startStopSeq,
      });
      // Revalidate live checkout immediately after async journal reads, handover write, and close
      // so a checkout mutation during retirement can never launch in dangerous bypass mode.
      if (safetyTier === 'dangerous') {
        const postRetireCheckout = await this.inspectCheckout(this.checkout);
        if (!sameCheckout(session.checkout, postRetireCheckout)) {
          if (localAutostart) {
            safetyTier = 'sandboxed';
          } else {
            throw new Error(
              'Dangerous Co-Pilot confirmation no longer matches the displayed launch metadata',
            );
          }
        }
      }
    }
    if (this.disposed || this.stopSequence !== startStopSeq)
      throw new Error('Co-Pilot start was stopped');
    // An interrupted ensure keeps its precommitted UUID. A terminal process requires an explicit
    // new Start and a fresh UUID, never an uncertain resume or a replayed first message.
    const attempt = this.persisted!.pendingNativeSessionId ?? randomUUID();
    const commandId = `copilot-bootstrap:${attempt}`;
    const startedAt = this.timestamp();
    this.operatorStopped = false;
    delete this.persisted!.operatorStopped;
    if (!localAutostart) {
      this.autoRecoveryTimestamps = [];
    }
    this.clearAutoRecoveryTimer();
    const includeHandover = Boolean(
      this.persisted?.handoverBinding &&
      this.persisted.handoverBinding.ownerPrincipalId === owner &&
      this.persisted.handoverBinding.successorSessionId === attempt,
    );
    if (!includeHandover && this.persisted) {
      delete this.persisted.handoverBinding;
    }
    Object.assign(session, {
      runner: primary.runner,
      model: primary.model,
      effort: primary.effort,
      ...(activeFallback ? { activeFallback } : {}),
      safetyTier,
      status: 'starting',
      nativeSession: { sessionId: attempt, executionNodeId: 'local' },
      startedAt,
      updatedAt: startedAt,
      createdAt: session.createdAt ?? startedAt,
      dangerousLaunch: effectiveBinding,
      lastDelivery: this.idleDelivery(startedAt),
    });
    if (!activeFallback) delete session.activeFallback;
    if (!continuation && !localAutostart && params.safetyTier === 'sandboxed') {
      delete this.persisted!.approvedDangerousConfirmation;
      delete this.persisted!.approvedDangerousDirtyPaths;
    }
    this.persisted!.nativeOwnerPrincipalId = owner;
    this.persisted!.pendingNativeSessionId = attempt;
    delete this.persisted!.stoppedNativeSessionId;
    this.watchNative(owner);
    await this.persist();
    this.emitRuntime();
    await this.enqueueBootstrapWrite(async () => {
      const brief = await this.buildBootstrap({
        runtime: { runner, model, safetyTier, nativeSession: session.nativeSession },
        checkout: session.checkout,
        store: this.store,
        includeHandover,
      });
      await this.store.writeBootstrap(brief);
    });
    const originator = currentSessionOriginator();
    const requester: NativeSessionRequester | undefined =
      originator.kind === 'principal'
        ? {
            principalId: originator.principalId,
            principalGeneration: originator.principalGeneration ?? 0,
          }
        : undefined;
    authorize();
    if (this.hasStopIntent(attempt)) throw new Error('Co-Pilot start was stopped');
    const trustedExecutable = await resolveTrustedNativeExecutable(runner, 'local');
    const info =
      continuation ??
      (await this.native.ensure(
        owner,
        {
          sessionId: attempt,
          runner,
          ...(model && model !== 'unknown' ? { model } : {}),
          effort,
          executionNodeId: 'local',
          cwd: session.checkout.path,
          mode: 'default',
          approvalMode: safetyTier === 'dangerous' ? 'bypass' : 'ask',
        },
        requester,
        trustedExecutable,
        copilotCliEnvironment(),
      ));
    if (
      info.workerManaged ||
      info.ownerPrincipalId !== owner ||
      info.id !== attempt ||
      info.executionNodeId !== 'local'
    )
      throw new Error('Co-Pilot native identity changed during ensure');
    if (this.disposed) throw new Error('Co-Pilot controller closed during launch');
    if (['closed', 'failed'].includes(info.state)) {
      if (!info.processPid || info.processStopped) {
        this.persisted!.stoppedNativeSessionId = info.id;
        delete this.persisted!.pendingNativeSessionId;
        await this.persist();
      }
      throw new Error('The previous native launch stopped; explicitly start a fresh conversation');
    }
    if (this.hasStopIntent(attempt)) {
      await this.native.close(owner, attempt);
      throw new Error('Co-Pilot start was stopped');
    }
    if (this.owner() !== owner)
      throw new Error('Co-Pilot owner changed during launch; stop the original session');
    authorize();
    await this.native.send(
      owner,
      attempt,
      commandId,
      `Read ${this.store.bootstrapPath} once to load your SOUL.md style guide, monitoring paths, and direct \`farmslot\` CLI tool directory, then reply with a single brief ready line (e.g. "Co-Pilot ready.") and stop. Do not run extra tool calls, RPC probes, source greps, or remote checks until the operator asks. Context is not authorization; propose side effects for operator confirmation and never approve, publish, merge, dispatch, or fan out without it.`,
    );
    const observed = await this.native.commandStatus(owner, attempt, commandId, true);
    if (this.disposed) throw new Error('Co-Pilot controller closed during launch');
    this.applyCommandObservation(observed);
    if (session.status === 'running') {
      delete this.persisted!.pendingRollover;
    }
    await this.persist();
    this.emitRuntime();
    if (session.status !== 'running')
      throw new Error(
        'Co-Pilot bootstrap acceptance is unconfirmed. Check the native command receipt before retrying.',
      );
    // Persist reusable dangerous-launch attestation only after every authorization check and
    // launch acceptance have succeeded, so a denied or failed start never saves approval.
    if (
      !continuation &&
      !localAutostart &&
      safetyTier === 'dangerous' &&
      params.safetyTier === 'dangerous' &&
      params.confirmation
    ) {
      this.persisted!.approvedDangerousConfirmation = {
        fingerprint: params.confirmation.fingerprint,
        typedPhrase: params.confirmation.typedPhrase,
        warningAcknowledged: true,
      };
      this.persisted!.approvedDangerousDirtyPaths = [...session.checkout.dirtyPaths];
    }
    session.workload = this.workload(true);
    session.updatedAt = this.timestamp();
    delete this.persisted!.pendingRollover;
    await this.persist();
    await this.audit('start', {
      runner,
      model,
      effort,
      safetyTier,
      sessionId: attempt,
      ...(isRotate
        ? {
            rotatedFrom: rotateFrom?.id ?? resumePendingRollover?.fromSessionId,
            rolloverReason,
          }
        : {}),
    });
    this.scheduleNextHygieneDeadline();
    this.emitRuntime();
    return {
      session,
      nativeSession: observed.session,
      reused: Boolean(continuation),
      reconnected: Boolean(continuation),
      ...(isRotate ? { rotated: true } : {}),
    };
  }
  async stop(
    params: CopilotStopParams = {},
    authorize: () => void = () => {},
  ): Promise<CopilotStopResult> {
    this.stopSequence += 1;
    const { session } = await this.actionStatus();
    let settledLaunchFailure: string | undefined;
    this.legacyCandidates = await this.tmux.listCandidates(COPILOT_TMUX_SESSION);
    if (this.legacyCandidates.length) {
      if (
        !this.legacyOwned ||
        this.legacyCandidates.length !== 1 ||
        this.legacyCandidates[0] !== COPILOT_TMUX_SESSION
      )
        throw new Error('Refusing to stop an unowned or ambiguous legacy Co-Pilot terminal');
      authorize();
      await this.tmux.kill(COPILOT_TMUX_SESSION);
      this.legacyOwned = false;
      this.legacyCandidates = [];
    }
    if (session.nativeSession) {
      const owner = this.owner();
      if (owner !== this.persisted!.nativeOwnerPrincipalId)
        throw new Error('Co-Pilot native execution owner changed');
      const id = session.nativeSession.sessionId;
      authorize();
      session.status = 'stopping';
      await this.persist();
      this.emitRuntime();
      const closeIfPresent = async () => {
        let observed: NativeSessionInfo;
        try {
          observed = await this.native.inspect(owner, id);
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === 'NOT_FOUND')
            return;
          throw error;
        }
        this.assertNative(observed, owner, id);
        if (observed.state === 'closed' && observed.processStopped) return;
        authorize();
        await this.native.close(owner, id);
      };
      // Close a materialized process promptly. A pre-ensure reservation remains fenced
      // until its in-flight launch settles, then the host confirms absence or closure.
      await closeIfPresent();
      if (this.startPromise) {
        const [launch] = await Promise.allSettled([this.startPromise]);
        if (launch.status === 'rejected')
          settledLaunchFailure =
            launch.reason instanceof Error ? launch.reason.message : String(launch.reason);
        await closeIfPresent();
      }
      this.persisted!.stoppedNativeSessionId = id;
    }
    session.status = 'stopped';
    session.stoppedAt = this.timestamp();
    session.updatedAt = session.stoppedAt;
    session.terminalReason = params.reason?.trim() || 'operator-requested';
    session.workload = this.workload(false);
    this.operatorStopped = true;
    this.persisted!.operatorStopped = true;
    delete this.persisted!.pendingRollover;
    delete this.persisted!.handoverBinding;
    this.pendingHardRollover = false;
    this.clearAutoRecoveryTimer();
    this.clearHygieneTimer();
    delete this.persisted!.pendingNativeSessionId;
    // Keep the shared metadata listener so an open closed history hears host recovery.
    // It owns no transcript tap, collector or timer.
    await this.persist();
    await this.audit('stop', {
      reason: session.terminalReason,
      ...(settledLaunchFailure ? { settledLaunchFailure } : {}),
    });
    this.emitRuntime();
    return { ok: true, session };
  }
  async getSoul(): Promise<CopilotSoulGetResult> {
    await this.initialize();
    return readCopilotSoul(this.store);
  }
  async setSoul(
    params: CopilotSoulSetParams,
    authorize: () => void = () => {},
  ): Promise<CopilotSoulSetResult> {
    await this.initialize();
    return this.enqueueBootstrapWrite(async () => {
      authorize();
      const result = await writeCopilotSoul(this.store, params);
      resourceRevisions.advance({ family: 'copilot', ownerId: 'gateway-copilot' });
      const { bootstrapRefreshed, checkout } = await this.refreshBootstrap('SOUL.md');
      await this.auditConfigUpdate(
        'soul-update',
        {
          reset: Boolean(params.reset),
          isCustom: result.isCustom,
          bootstrapRefreshed,
          bytes: Buffer.byteLength(result.content, 'utf8'),
        },
        checkout,
      );
      return { ...result, bootstrapRefreshed };
    });
  }
  async getMemory(): Promise<CopilotMemoryGetResult> {
    await this.initialize();
    return readCopilotMemory(this.store);
  }
  async setMemory(
    params: CopilotMemorySetParams,
    authorize: () => void = () => {},
  ): Promise<CopilotMemorySetResult> {
    await this.initialize();
    return this.enqueueBootstrapWrite(async () => {
      authorize();
      const result = await writeCopilotMemory(this.store, params);
      resourceRevisions.advance({ family: 'copilot', ownerId: 'gateway-copilot' });
      const { bootstrapRefreshed, checkout } = await this.refreshBootstrap('MEMORY.md');
      await this.auditConfigUpdate(
        'memory-update',
        {
          operation: 'set',
          enabled: result.enabled,
          updatedContent: params.content !== undefined,
          bootstrapRefreshed,
          bytes: result.byteLength,
        },
        checkout,
      );
      return { ...result, bootstrapRefreshed };
    });
  }
  async appendMemory(
    params: CopilotMemoryAppendParams,
    authorize: () => void = () => {},
  ): Promise<CopilotMemoryAppendResult> {
    await this.initialize();
    return this.enqueueBootstrapWrite(async () => {
      authorize();
      const result = await appendCopilotMemory(this.store, params);
      if (result.duplicate) {
        return result;
      }
      resourceRevisions.advance({ family: 'copilot', ownerId: 'gateway-copilot' });
      const { bootstrapRefreshed, checkout } = await this.refreshBootstrap('MEMORY.md');
      await this.auditConfigUpdate(
        'memory-update',
        {
          operation: 'append',
          enabled: result.enabled,
          hasSection: Boolean(params.section?.trim()),
          bootstrapRefreshed,
          bytes: result.byteLength,
        },
        checkout,
      );
      return { ...result, bootstrapRefreshed };
    });
  }
  listArtifacts(params: CopilotArtifactsListParams = {}): Promise<CopilotArtifactsListResult> {
    return this.artifactsStore.list(params);
  }
  getArtifact(params: CopilotArtifactsGetParams): Promise<CopilotArtifactsGetResult> {
    return this.artifactsStore.get(params);
  }
  async registerArtifact(
    params: CopilotArtifactsRegisterParams,
    authorize: () => void = () => {},
  ): Promise<CopilotArtifactsRegisterResult> {
    authorize();
    const result = await this.artifactsStore.register(params);
    resourceRevisions.advance({ family: 'copilot', ownerId: 'gateway-copilot' });
    return result;
  }
  async linkRunHtmlReport(
    input: LinkRunHtmlReportInput,
  ): Promise<CopilotArtifactsRegisterResult | null> {
    const result = await this.artifactsStore.linkRunHtmlReport(input);
    if (result) {
      resourceRevisions.advance({ family: 'copilot', ownerId: 'gateway-copilot' });
    }
    return result;
  }
  private async flushObservedAssistantSegment(sessionId: string, at?: string): Promise<void> {
    const entry = this.observedActiveAssistantSegment;
    if (!entry) return;
    this.observedActiveAssistantSegment = null;
    try {
      const recorded = await this.artifactsStore.indexVisualCardsFromAssistantText({
        sessionId,
        entryKey: entry.firstSequence,
        text: entry.text,
        at: at || entry.lastAt,
      });
      if (recorded.length > 0) {
        resourceRevisions.advance({ family: 'copilot', ownerId: 'gateway-copilot' });
      }
    } catch (error) {
      // Artifact index writes are secondary to session continuity; log and recover so a disk or
      // corrupt-index error never drops native session events or aborts a Co-Pilot rollover.
      console.warn(
        '[copilot-artifacts] Failed to index assistant visual cards:',
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  private async refreshBootstrap(
    label: string,
  ): Promise<{ bootstrapRefreshed: boolean; checkout?: CopilotCheckoutIdentity }> {
    const session = this.persisted?.session;
    let bootstrapRefreshed = true;
    let checkout = session?.checkout;
    try {
      checkout ??= await this.inspectCheckout(this.checkout);
      const resolved = session
        ? { runner: session.runner, model: session.model }
        : resolveCopilotRunner();
      const brief = await this.buildBootstrap({
        runtime: {
          runner: resolved.runner,
          model: resolved.model,
          safetyTier: session?.safetyTier ?? initialSafetyTier(),
          ...(session?.nativeSession ? { nativeSession: session.nativeSession } : {}),
        },
        checkout,
        store: this.store,
        includeHandover: Boolean(
          this.persisted?.handoverBinding &&
          this.persisted.nativeOwnerPrincipalId ===
            this.persisted.handoverBinding.ownerPrincipalId &&
          session?.nativeSession?.sessionId === this.persisted.handoverBinding.successorSessionId,
        ),
      });
      await this.store.writeBootstrap(brief);
    } catch (error) {
      bootstrapRefreshed = false;
      console.warn(
        `[copilot] ${label} saved, but failed to refresh bootstrap.md:`,
        error instanceof Error ? error.message : String(error),
      );
    }
    return { bootstrapRefreshed, checkout };
  }
  private async auditConfigUpdate(
    action: 'soul-update' | 'memory-update',
    detail: Record<string, unknown>,
    checkout?: CopilotCheckoutIdentity,
  ): Promise<void> {
    if (this.persisted?.session) {
      await this.audit(action, detail);
      return;
    }
    await this.store.appendAudit({
      id: randomUUID(),
      ts: this.timestamp(),
      action,
      runtimeId: 'gateway-copilot',
      safetyTier: initialSafetyTier(),
      checkout: checkout?.path ?? this.checkout,
      branch: checkout?.branch ?? '',
      head: checkout?.head ?? '',
      detail,
    });
  }
  private backgroundFailed(error: unknown): void {
    // Stop the failed observer. The next status read persists/reports this failure and
    // can recover after storage/source repair; it never retries a model command.
    this.backgroundFailure = error instanceof Error ? error : new Error(String(error));
    this.stopNative?.();
    this.stopNative = undefined;
    this.watchedOwner = undefined;
  }
  private watchNative(owner: string): void {
    if (this.watchedOwner === owner) return;
    this.stopNative?.();
    this.watchedOwner = owner;
    this.stopNative = this.observeNative(owner, () => {
      const target = this.persisted?.session.nativeSession;
      if (target && this.persisted?.stoppedNativeSessionId === target.sessionId)
        resourceRevisions.advance({ family: 'copilot', ownerId: 'gateway-copilot' });
      void this.reconcile(true)
        .then(() => {
          if (
            this.initialized &&
            !this.disposed &&
            !this.rollingOver &&
            !this.startPromise &&
            this.persisted?.session.status === 'running'
          ) {
            const runningSession = this.persisted.session;
            const runningId = runningSession.nativeSession?.sessionId;
            if (resolveCopilotHygienePolicy(runningSession).autoRollover) {
              void this.checkSessionHygiene()
                .catch((error) => this.reportBackgroundHygieneFailure(error))
                .finally(() => this.scheduleNextHygieneDeadline());
            } else if (this.native.read && runningId) {
              this.scheduleBackgroundArtifactPoll(owner, runningId);
            }
          }
        })
        .catch((error) => this.backgroundFailed(error));
    });
  }
  private scheduleBackgroundArtifactPoll(owner: string, sessionId: string): void {
    if (this.disposed) return;
    if (this.backgroundArtifactPolling) {
      this.backgroundArtifactPollAgain = true;
      return;
    }
    let finished = false;
    const run = (async () => {
      try {
        do {
          this.backgroundArtifactPollAgain = false;
          if (
            this.disposed ||
            this.rollingOver ||
            this.startPromise ||
            this.persisted?.session.status !== 'running' ||
            this.persisted.session.nativeSession?.sessionId !== sessionId
          ) {
            return;
          }
          try {
            await this.inspectOrPollSession(owner, sessionId, MAX_HYGIENE_READ_PAGES);
          } catch (error) {
            // Recoverable background artifact poll on native change notification; log and continue
            // so transient read errors never disrupt the Co-Pilot runtime watcher.
            if (!this.disposed && !isNotFoundError(error) && !isSourceUnavailableError(error)) {
              console.warn(
                '[copilot-artifacts] Background visual card poll failed:',
                error instanceof Error ? error.message : String(error),
              );
            }
          }
        } while (this.backgroundArtifactPollAgain && !this.disposed);
      } finally {
        finished = true;
        this.backgroundArtifactPolling = undefined;
      }
    })();
    if (!finished) {
      this.backgroundArtifactPolling = run;
    }
  }
  private resumedReason(): string {
    return 'This Co-Pilot was resumed from another native view. Stop it before starting another.';
  }
  private async retiredNativeResumed(owner: string, id: string): Promise<boolean> {
    let info: NativeSessionInfo;
    try {
      info = await this.native.inspect(owner, id);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'NOT_FOUND')
        return false;
      throw error;
    }
    this.assertNative(info, owner, id);
    return (
      !['closed', 'failed'].includes(info.state) || Boolean(info.processPid && !info.processStopped)
    );
  }
  private isStopping(): boolean {
    return this.persisted?.session.status === 'stopping';
  }
  private hasStopIntent(id: string): boolean {
    return this.isStopping() || this.persisted?.stoppedNativeSessionId === id;
  }
  private assertNative(info: NativeSessionInfo, owner: string, id: string): void {
    if (
      info.workerManaged ||
      info.ownerPrincipalId !== owner ||
      info.id !== id ||
      info.executionNodeId !== 'local'
    )
      throw new Error('Co-Pilot native source identity changed');
  }
  private applyCommandObservation(observed: NativeCommandObservation): void {
    const session = this.persisted!.session;
    const id = session.nativeSession?.sessionId;
    if (
      !id ||
      observed.session.id !== id ||
      session.status === 'stopping' ||
      this.persisted!.stoppedNativeSessionId === id
    )
      return;
    this.assertNative(observed.session, this.persisted!.nativeOwnerPrincipalId!, id);
    const receipt = observed.receipt;
    if (['closed', 'failed'].includes(observed.session.state)) {
      session.status = 'stopped';
      session.terminalReason =
        observed.session.recovery ?? observed.session.error ?? 'native-session-stopped';
      if (!observed.session.processPid || observed.session.processStopped) {
        this.persisted!.stoppedNativeSessionId = id;
        delete this.persisted!.pendingNativeSessionId;
      }
    } else if (receipt?.accepted && receipt.generation === observed.session.generation) {
      session.status = 'running';
      delete this.persisted!.pendingNativeSessionId;
      delete session.terminalReason;
    } else {
      if (
        session.lastDelivery.id === `copilot-bootstrap:${id}` &&
        session.lastDelivery.state === 'accepted'
      )
        return;
      session.status =
        receipt?.state === 'failed' || (receipt?.state === 'unknown' && !this.startPromise)
          ? 'failed'
          : 'starting';
      session.terminalReason = receipt
        ? 'Awaiting a confirmed native bootstrap receipt'
        : 'Bootstrap has not been submitted; explicitly Start to continue';
    }
    if (receipt)
      session.lastDelivery = {
        id: `copilot-bootstrap:${id}`,
        state: receipt.accepted ? 'accepted' : 'deferred',
        requestedAt: session.startedAt ?? this.timestamp(),
        ...(receipt.accepted ? { settledAt: this.timestamp() } : {}),
        ...(!receipt.accepted ? { reason: session.terminalReason } : {}),
      };
  }
  private reconcile(force = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.reconciling) {
      this.reconcileAgain ||= force;
      return this.reconciling;
    }
    if (!force && this.now().getTime() - this.checkedAt < RECONCILE_MS) return Promise.resolve();
    this.reconciling = (async () => {
      do {
        this.reconcileAgain = false;
        this.checkedAt = this.now().getTime();
        await this.reconcileOnce();
      } while (this.reconcileAgain);
    })().finally(() => {
      this.reconciling = undefined;
    });
    return this.reconciling;
  }
  private async reconcileOnce(): Promise<void> {
    const session = this.persisted?.session;
    if (!session?.nativeSession) {
      this.legacyCandidates = await this.tmux.listCandidates(COPILOT_TMUX_SESSION);
      if (session && this.legacyCandidates.length) {
        session.status =
          this.legacyOwned && this.legacyCandidates.length === 1 ? 'running' : 'ambiguous';
        session.terminalReason = this.legacyReason();
      } else if (session && ['starting', 'running', 'reconnecting'].includes(session.status)) {
        session.status = 'stopped';
        session.terminalReason = 'legacy-terminal-missing';
      }
      return;
    }
    if (this.isStopping() || this.rollingOver) return;
    const expected = session.nativeSession.sessionId;
    const previousStatus = session.status;
    try {
      if (this.persisted!.stoppedNativeSessionId === expected) {
        const resumed = await this.retiredNativeResumed(
          this.persisted!.nativeOwnerPrincipalId!,
          expected,
        );
        if (
          this.disposed ||
          this.isStopping() ||
          this.rollingOver ||
          this.persisted?.session.nativeSession?.sessionId !== expected
        )
          return;
        session.status = resumed ? 'failed' : 'stopped';
        if (resumed) session.terminalReason = this.resumedReason();
        await this.persist();
        this.emitRuntime();
        return;
      }
      if (this.persisted!.nativeOwnerPrincipalId)
        this.watchNative(this.persisted!.nativeOwnerPrincipalId);
      const owner = this.owner();
      if (owner !== this.persisted!.nativeOwnerPrincipalId)
        throw new Error('Co-Pilot native execution owner changed');
      const observed = await this.native.commandStatus(
        owner,
        expected,
        `copilot-bootstrap:${expected}`,
      );
      if (
        this.disposed ||
        this.rollingOver ||
        this.persisted?.session.nativeSession?.sessionId !== expected ||
        this.hasStopIntent(expected)
      )
        return;
      this.applyCommandObservation(observed);
      if (!this.initialized && session.status === 'running') {
        session.reconnectedAt = this.timestamp();
        // Perform startup replay once on reconnect so pre-restart visual cards are indexed without
        // adding extra native inspect calls during subsequent throttled `copilot.status` refreshes.
        if (
          this.native.read &&
          this.persisted?.nativeOwnerPrincipalId &&
          !this.disposed &&
          !this.rollingOver &&
          this.persisted.session.nativeSession?.sessionId === expected
        ) {
          await this.inspectOrPollSession(
            this.persisted.nativeOwnerPrincipalId,
            expected,
            MAX_HYGIENE_READ_PAGES,
          );
        }
      }
    } catch (error) {
      if (
        this.rollingOver ||
        this.persisted?.session.nativeSession?.sessionId !== expected ||
        this.persisted.session.status === 'stopping'
      )
        return;
      if (
        previousStatus === 'reconnecting' &&
        isNotFoundError(error) &&
        !this.hasStopIntent(expected) &&
        !this.startPromise &&
        this.persisted?.pendingNativeSessionId !== expected
      ) {
        session.status = 'stopped';
        session.terminalReason = 'native-session-not-found';
        this.persisted!.stoppedNativeSessionId = expected;
        delete this.persisted!.pendingNativeSessionId;
      } else {
        session.status = this.hasStopIntent(expected) ? 'failed' : 'reconnecting';
        session.terminalReason = (error as Error).message;
      }
    }
    await this.persist();
    this.emitRuntime();
    if (
      this.initialized &&
      !this.disposed &&
      !this.rollingOver &&
      !this.operatorStopped &&
      !this.persisted?.operatorStopped &&
      !this.legacyCandidates.length &&
      session.autostart &&
      previousStatus === 'reconnecting' &&
      (session.status === 'stopped' || session.status === 'failed') &&
      this.persisted?.stoppedNativeSessionId === expected
    ) {
      this.scheduleAutoRecovery(expected, session.terminalReason);
    }
  }
  /**
   * Evaluate session hygiene policy (hard context guard, idle soft context rollover, and max age).
   * Never interrupts an active turn (`running` / `waiting` / `starting` or pending requests).
   */
  checkSessionHygiene(): Promise<CopilotHygieneCheckResult> {
    if (this.hygieneChecking) return this.hygieneChecking;
    this.hygieneChecking = this.checkSessionHygieneOnce().finally(() => {
      this.hygieneChecking = undefined;
    });
    return this.hygieneChecking;
  }
  private async checkSessionHygieneOnce(): Promise<CopilotHygieneCheckResult> {
    if (
      this.disposed ||
      this.rollingOver ||
      this.startPromise ||
      this.operatorStopped ||
      this.persisted?.operatorStopped
    ) {
      return { action: 'none' };
    }
    const session = this.persisted?.session;
    if (!session || session.status !== 'running' || !session.nativeSession) {
      return { action: 'none' };
    }
    const policy = resolveCopilotHygienePolicy(session);
    if (!policy.autoRollover) {
      return { action: 'none' };
    }
    const owner = this.persisted?.nativeOwnerPrincipalId;
    if (!owner) return { action: 'none' };
    const id = session.nativeSession.sessionId;
    if (this.persisted?.stoppedNativeSessionId === id) {
      return { action: 'none' };
    }

    const snapshot = await this.inspectOrPollSession(owner, id, MAX_HYGIENE_READ_PAGES);
    if (!snapshot || this.disposed || this.persisted?.session.nativeSession?.sessionId !== id) {
      return { action: 'none' };
    }
    if (['closed', 'failed', 'closing'].includes(snapshot.session.state)) {
      return { action: 'none' };
    }
    // Defer decisions until the incremental journal cursor has caught up to the tail.
    if (!snapshot.caughtUp) {
      return { action: 'none' };
    }

    const activeTurn = isActiveNativeTurn(
      snapshot.session,
      snapshot.pendingRequests,
      snapshot.commands,
    );
    const fillPercent = this.observedContextFill?.fillPercent;
    const overHardThreshold =
      (fillPercent !== undefined && fillPercent >= policy.hardContextPercent) ||
      this.pendingHardRollover;

    if (overHardThreshold) {
      const hardReason =
        fillPercent !== undefined
          ? `hard-context-threshold (${fillPercent}% >= ${policy.hardContextPercent}%)`
          : `hard-context-threshold (>= ${policy.hardContextPercent}%)`;
      if (activeTurn) {
        this.pendingHardRollover = true;
        return { action: 'deferred-active-turn', reason: hardReason };
      }

      // Runner supports same-session compaction and we haven't already tried compacting this session.
      if (
        snapshot.session.capabilities.contextCompaction === true &&
        this.hardCompactionAttemptedForSessionId !== id
      ) {
        this.hardCompactionAttemptedForSessionId = id;
        this.pendingHardRollover = false;
        const compactCommandId = `copilot-compact:${id}:${this.now().getTime()}`;
        try {
          const sendResult = await this.native.send(
            owner,
            id,
            compactCommandId,
            '/compact Preserve active operator continuity, open follow-ups, pending decisions, and recent findings; drop stale verbose tool logs.',
          );
          let accepted = sendResult.accepted && !sendResult.queued;
          if (!accepted && !sendResult.queued) {
            const observed = await this.native.commandStatus(owner, id, compactCommandId, true);
            accepted = Boolean(observed.receipt?.accepted && !observed.receipt?.queued);
          }
          if (accepted) {
            await this.audit('compact', {
              sessionId: id,
              reason: hardReason,
              ...(fillPercent !== undefined ? { contextFillPercent: fillPercent } : {}),
            });
            return { action: 'compacted', reason: hardReason };
          }
        } catch {
          // Fall through to post-turn rollover if /compact delivery failed or was unconfirmed.
        }
      }

      const rolloverReason =
        this.hardCompactionAttemptedForSessionId === id
          ? `hard-context-after-compaction (${fillPercent ?? policy.hardContextPercent}% >= ${policy.hardContextPercent}%)`
          : hardReason;
      this.pendingHardRollover = false;
      return this.runAutomaticRollover(rolloverReason);
    }

    // Soft context threshold and max session age ONLY trigger when idle >= idleMinutesBeforeRollover and no turn is active.
    if (activeTurn) {
      return { action: 'none' };
    }

    const nowMs = this.now().getTime();
    const startedMs = session.startedAt ? Date.parse(session.startedAt) : Number.NaN;
    const lastActivityMs =
      this.observedLastActivityMs ?? (Number.isFinite(startedMs) ? startedMs : nowMs);
    const idleMs = Math.max(0, nowMs - lastActivityMs);
    const requiredIdleMs = policy.idleMinutesBeforeRollover * 60_000;
    if (idleMs < requiredIdleMs) {
      return { action: 'none' };
    }

    if (fillPercent !== undefined && fillPercent >= policy.rolloverContextPercent) {
      const reason = `idle-context-threshold (${fillPercent}% >= ${policy.rolloverContextPercent}%)`;
      return this.runAutomaticRollover(reason);
    }

    if (Number.isFinite(startedMs)) {
      const ageMs = Math.max(0, nowMs - startedMs);
      const maxAgeMs = policy.maxSessionAgeHours * 3_600_000;
      if (ageMs >= maxAgeMs) {
        const ageHours = (ageMs / 3_600_000).toFixed(1);
        const reason = `max-session-age (${ageHours}h >= ${policy.maxSessionAgeHours}h)`;
        return this.runAutomaticRollover(reason);
      }
    }

    return { action: 'none' };
  }
  private scheduleNextHygieneDeadline(): void {
    this.clearHygieneTimer();
    if (this.disposed || this.hygieneCheckIntervalMs <= 0) return;
    const session = this.persisted?.session;
    if (!session || session.status !== 'running' || !session.nativeSession) return;
    const policy = resolveCopilotHygienePolicy(session);
    if (!policy.autoRollover) return;

    const nowMs = this.now().getTime();
    const startedMs = session.startedAt ? Date.parse(session.startedAt) : Number.NaN;
    const lastActivityMs =
      this.observedLastActivityMs ?? (Number.isFinite(startedMs) ? startedMs : nowMs);
    const idleDeadlineMs = lastActivityMs + policy.idleMinutesBeforeRollover * 60_000;
    const fillPercent = this.observedContextFill?.fillPercent;

    let nextDeadlineMs: number | undefined;
    if (fillPercent !== undefined && fillPercent >= policy.rolloverContextPercent) {
      nextDeadlineMs = idleDeadlineMs;
    }
    if (Number.isFinite(startedMs)) {
      const ageDeadlineMs = Math.max(
        startedMs + policy.maxSessionAgeHours * 3_600_000,
        idleDeadlineMs,
      );
      nextDeadlineMs =
        nextDeadlineMs === undefined ? ageDeadlineMs : Math.min(nextDeadlineMs, ageDeadlineMs);
    }
    if (nextDeadlineMs === undefined) return;

    // Schedule one-shot deadline (bounded to Node's safe setTimeout max); watchNative re-arms on any new activity.
    const delayMs = Math.min(Math.max(1_000, nextDeadlineMs - nowMs), 2_147_483_647);
    this.hygieneTimer = setTimeout(() => {
      this.hygieneTimer = undefined;
      void this.checkSessionHygiene()
        .catch((error) => this.reportBackgroundHygieneFailure(error))
        .finally(() => this.scheduleNextHygieneDeadline());
    }, delayMs);
    this.hygieneTimer.unref?.();
  }
  private clearHygieneTimer(): void {
    if (this.hygieneTimer) {
      clearTimeout(this.hygieneTimer);
      this.hygieneTimer = undefined;
    }
  }
  private async runAutomaticRollover(reason: string): Promise<CopilotHygieneCheckResult> {
    const nowMs = this.now().getTime();
    if (nowMs - this.lastAutoRolloverFailureMs < AUTO_ROLLOVER_FAILURE_COOLDOWN_MS) {
      return { action: 'none' };
    }
    try {
      await this.startWithPolicy({ mode: 'rotate', reason }, true);
      return { action: 'rolled-over', reason };
    } catch (error) {
      if (isBusyNativeError(error)) {
        return { action: 'deferred-active-turn', reason };
      }
      this.lastAutoRolloverFailureMs = this.now().getTime();
      await this.audit('rollover', {
        reason,
        automatic: true,
        failed: true,
        error: error instanceof Error ? error.message : String(error),
      }).catch(() => undefined);
      return { action: 'none' };
    }
  }
  /** Serialize all session journal polls across watchNative, hygiene, startup, and rollover. */
  private inspectOrPollSession(
    owner: string,
    sessionId: string,
    maxPages = MAX_HYGIENE_READ_PAGES,
  ): Promise<{
    session: NativeSessionInfo;
    pendingRequests: NativeSessionEvent[];
    commands: NativeCommandReceipt[];
    caughtUp: boolean;
  } | null> {
    const next = this.sessionPollQueue.then(
      () => this.inspectOrPollSessionUnlocked(owner, sessionId, maxPages),
      () => this.inspectOrPollSessionUnlocked(owner, sessionId, maxPages),
    );
    this.sessionPollQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
  private async inspectOrPollSessionUnlocked(
    owner: string,
    sessionId: string,
    maxPages = MAX_HYGIENE_READ_PAGES,
  ): Promise<{
    session: NativeSessionInfo;
    pendingRequests: NativeSessionEvent[];
    commands: NativeCommandReceipt[];
    caughtUp: boolean;
  } | null> {
    if (this.observedSessionId !== sessionId) {
      this.resetObservedSession(sessionId);
    }
    if (this.native.read) {
      let latestSession: NativeSessionInfo | undefined;
      let pendingRequests: NativeSessionEvent[] = [];
      let commands: NativeCommandReceipt[] = [];
      let caughtUp = true;
      for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
        let page;
        try {
          page = await observeExistingNativeHost(() =>
            this.native.read!(owner, sessionId, this.observedCursor, 500),
          );
        } catch (error) {
          if (isNotFoundError(error)) return null;
          throw error;
        }
        latestSession = page.session;
        pendingRequests = page.pendingRequests;
        commands = page.commands;
        if (page.cursor > this.observedCursor) {
          this.observedCursor = page.cursor;
        }
        for (const event of page.events) {
          const eventMs = Date.parse(event.at);
          if (Number.isFinite(eventMs)) {
            this.observedLastActivityMs = Math.max(this.observedLastActivityMs ?? eventMs, eventMs);
          }
          this.observedRecentEvents.push(event);
          const isInternalCommand =
            event.commandId?.startsWith('copilot-bootstrap:') ||
            event.commandId?.startsWith('copilot-compact:');
          if (!isInternalCommand) {
            if (event.type === 'text.delta') {
              const delta = event.text ?? '';
              const active = this.observedActiveAssistantSegment;
              if (
                active &&
                active.generation === event.generation &&
                active.commandId === event.commandId
              ) {
                if (active.text.length < 524_288) {
                  active.text += delta;
                  active.lastAt = event.at;
                }
              } else {
                if (active) {
                  await this.flushObservedAssistantSegment(sessionId, event.at);
                }
                // Match `nativeTimeline`: even an empty first `text.delta` anchors the entry key.
                this.observedActiveAssistantSegment = {
                  generation: event.generation,
                  commandId: event.commandId,
                  firstSequence: event.sequence,
                  text: delta,
                  lastAt: event.at,
                };
              }
            } else if (event.type === 'tool.started' || event.type === 'tool.completed') {
              const identity = event.nativeId
                ? JSON.stringify([event.generation, event.commandId, event.nativeId])
                : undefined;
              // Match `nativeTimeline`: updating an existing tool entry in place does NOT push a
              // new row or split an assistant entry; only a new tool entry splits.
              if (!identity || !this.observedToolIdentities.has(identity)) {
                if (identity) this.observedToolIdentities.add(identity);
                await this.flushObservedAssistantSegment(sessionId, event.at);
              }
            } else if (event.type === 'plan.updated') {
              if (event.plan) {
                const identity = JSON.stringify([
                  event.generation,
                  event.commandId,
                  event.plan.kind,
                ]);
                if (!this.observedPlanIdentities.has(identity)) {
                  this.observedPlanIdentities.add(identity);
                  await this.flushObservedAssistantSegment(sessionId, event.at);
                }
              }
            } else if (event.type === 'turn.changes') {
              if (
                event.changes &&
                (event.changes.files.length > 0 || Boolean(event.changes.unavailable))
              ) {
                await this.flushObservedAssistantSegment(sessionId, event.at);
              }
            } else if (event.type === 'approval.resolved') {
              if (event.request) {
                await this.flushObservedAssistantSegment(sessionId, event.at);
              }
            } else if (
              event.type === 'thinking.delta' ||
              event.type === 'turn.completed' ||
              event.type === 'session.closed' ||
              event.type === 'command.submitted' ||
              event.type === 'error'
            ) {
              // Split assistant segments at the exact boundaries used by `nativeTimeline` so
              // post-tool visual cards share `(entryKey, cardIndex)` parity with `This session`.
              await this.flushObservedAssistantSegment(sessionId, event.at);
            }
          }
        }
        if (this.observedRecentEvents.length > MAX_OBSERVED_RECENT_EVENTS) {
          this.observedEventsTruncated = true;
          this.observedRecentEvents.splice(
            0,
            this.observedRecentEvents.length - MAX_OBSERVED_RECENT_EVENTS,
          );
        }
        this.observedContextFill = resolveNativeSessionContextFill(
          page.session,
          page.events,
          this.observedContextFill,
        );
        if (!page.hasMore || page.events.length === 0) {
          caughtUp = true;
          break;
        }
        caughtUp = false;
      }
      if (!latestSession) return null;
      return { session: latestSession, pendingRequests, commands, caughtUp };
    }
    try {
      const info = await this.native.inspect(owner, sessionId);
      this.observedContextFill = resolveNativeSessionContextFill(
        info,
        [],
        this.observedContextFill,
      );
      return { session: info, pendingRequests: [], commands: [], caughtUp: true };
    } catch (error) {
      if (isNotFoundError(error)) return null;
      throw error;
    }
  }
  private async retireSessionForRollover(input: {
    owner: string;
    previousSessionId: string;
    successorSessionId: string;
    wasActive: boolean;
    rolloverReason: string;
    safetyTier: 'sandboxed' | 'dangerous';
    runner: string;
    model: string;
    effort?: string;
    localAutostart: boolean;
    startStopSeq: number;
  }): Promise<void> {
    const session = this.persisted!.session;
    const {
      owner,
      previousSessionId,
      successorSessionId,
      wasActive,
      rolloverReason,
      safetyTier,
      runner,
      model,
      effort,
      localAutostart,
      startStopSeq,
    } = input;
    const readOwner = this.persisted?.nativeOwnerPrincipalId ?? owner;
    let pendingRequests: NativeSessionEvent[] = [];
    // Always read the retiring session journal (active or archived/stopped) so HANDOVER.md captures continuity.
    let fresh: Awaited<ReturnType<CopilotRuntimeController['inspectOrPollSession']>> = null;
    try {
      fresh = await this.inspectOrPollSession(
        readOwner,
        previousSessionId,
        MAX_HANDOVER_READ_PAGES,
      );
    } catch (error) {
      if (wasActive || !isSourceUnavailableError(error)) throw error;
    }
    if (this.disposed || this.stopSequence !== startStopSeq)
      throw new Error('Co-Pilot start was stopped');
    if (localAutostart && !resolveCopilotHygienePolicy(session).autoRollover) {
      throw new Error('Automatic Co-Pilot rollover was disabled');
    }
    if (wasActive && fresh && !['closed', 'failed'].includes(fresh.session.state)) {
      if (isActiveNativeTurn(fresh.session, fresh.pendingRequests, fresh.commands)) {
        throw Object.assign(
          new Error(
            'Cannot rotate Co-Pilot while a turn is active; wait for it to finish or stop first',
          ),
          { code: 'NATIVE_SESSION_BUSY' },
        );
      }
      pendingRequests = fresh.pendingRequests;
    }
    const rolledOverAt = this.timestamp();
    const contextFill = this.observedContextFill;
    const handoverMarkdown = buildCopilotHandoverMarkdown({
      previousSessionId,
      rolledOverAt,
      rolloverReason,
      contextFill,
      events: this.observedRecentEvents,
      eventsTruncated: this.observedEventsTruncated,
      pendingRequests,
    });
    const pendingRollover: PersistedPendingRollover = {
      fromSessionId: previousSessionId,
      successorSessionId,
      reason: rolloverReason,
      rolledOverAt,
      safetyTier,
      automatic: localAutostart,
      runner,
      model,
      ...(effort !== undefined ? { effort } : {}),
    };
    this.rollingOver = true;
    try {
      await this.enqueueBootstrapWrite(() => writeCopilotHandover(this.store, handoverMarkdown));
      if (this.disposed || this.stopSequence !== startStopSeq)
        throw new Error('Co-Pilot start was stopped');
      if (localAutostart && !resolveCopilotHygienePolicy(session).autoRollover) {
        throw new Error('Automatic Co-Pilot rollover was disabled');
      }
      if (wasActive) {
        // Re-check idle state after HANDOVER.md write, persist crash-recoverable rollover intent,
        // and enforce atomic ifIdle guard inside native close.
        const preClose = await this.inspectOrPollSession(owner, previousSessionId, 4);
        if (
          preClose &&
          !['closed', 'failed'].includes(preClose.session.state) &&
          isActiveNativeTurn(preClose.session, preClose.pendingRequests, preClose.commands)
        ) {
          throw Object.assign(
            new Error(
              'Cannot rotate Co-Pilot while a turn is active; wait for it to finish or stop first',
            ),
            { code: 'NATIVE_SESSION_BUSY' },
          );
        }
        this.persisted!.pendingRollover = pendingRollover;
        this.persisted!.handoverBinding = { ownerPrincipalId: owner, successorSessionId };
        await this.persist();
        try {
          await this.native.close(owner, previousSessionId, { ifIdle: true });
        } catch (error) {
          if (isBusyNativeError(error)) {
            // Confirmed refusal: clear intent and preserve the active session untouched.
            delete this.persisted!.pendingRollover;
            delete this.persisted!.handoverBinding;
            await this.persist();
            throw Object.assign(
              new Error(
                'Cannot rotate Co-Pilot while a turn is active; wait for it to finish or stop first',
              ),
              { code: 'NATIVE_SESSION_BUSY' },
            );
          }
          if (!isNotFoundError(error)) {
            // Unknown close outcome (e.g. socket drop): keep pendingRollover so startup reconciliation
            // can inspect the old session and either clear intent (if still alive) or finish rollover.
            throw error;
          }
        }
      } else {
        this.persisted!.pendingRollover = pendingRollover;
        this.persisted!.handoverBinding = { ownerPrincipalId: owner, successorSessionId };
      }
      this.persisted!.stoppedNativeSessionId = previousSessionId;
      this.persisted!.pendingNativeSessionId = successorSessionId;
      session.previousSessionId = previousSessionId;
      session.lastRolledOverAt = rolledOverAt;
      session.rolloverReason = rolloverReason;
      session.status = 'stopped';
      session.terminalReason = `rollover: ${rolloverReason}`;
      session.updatedAt = rolledOverAt;
      await this.flushObservedAssistantSegment(previousSessionId, rolledOverAt);
      this.resetObservedSession();
      await this.persist();
      await this.audit('rollover', {
        previousSessionId,
        successorSessionId,
        reason: rolloverReason,
        automatic: localAutostart,
        ...(contextFill ? { contextFillPercent: contextFill.fillPercent } : {}),
      });
      this.emitRuntime();
    } finally {
      this.rollingOver = false;
    }
  }
  private scheduleAutoRecovery(previousSessionId: string, reason?: string): void {
    if (this.autoRecoveryTimer || this.disposed || this.operatorStopped) return;
    const nowMs = this.now().getTime();
    this.autoRecoveryTimestamps = this.autoRecoveryTimestamps.filter(
      (ts) => nowMs - ts < AUTO_RECOVERY_WINDOW_MS,
    );
    if (this.autoRecoveryTimestamps.length >= MAX_AUTO_RECOVERIES_IN_WINDOW) {
      void this.audit('auto-recovery', {
        previousSessionId,
        reason: reason ?? 'disconnect',
        skipped: true,
        limit: MAX_AUTO_RECOVERIES_IN_WINDOW,
        windowMs: AUTO_RECOVERY_WINDOW_MS,
      }).catch(() => undefined);
      return;
    }
    const attemptIndex = this.autoRecoveryTimestamps.length;
    this.autoRecoveryTimestamps.push(nowMs);
    const delayMs = this.autoRecoveryBackoffMs[attemptIndex] ?? 0;
    const expectedStopSeq = this.stopSequence;
    const canAdmitRecovery = (): boolean =>
      !this.disposed &&
      !this.operatorStopped &&
      !this.persisted?.operatorStopped &&
      this.stopSequence === expectedStopSeq &&
      !this.startPromise &&
      !this.rollingOver &&
      !this.legacyCandidates.length &&
      Boolean(this.persisted?.session.autostart) &&
      this.persisted?.session.nativeSession?.sessionId === previousSessionId &&
      ['stopped', 'failed'].includes(this.persisted?.session.status ?? '');
    const run = async () => {
      this.autoRecoveryTimer = undefined;
      if (this.startPromise) {
        await Promise.allSettled([this.startPromise]);
      }
      if (!canAdmitRecovery()) return;
      await this.audit('auto-recovery', {
        previousSessionId,
        reason: reason ?? 'disconnect',
        attempt: attemptIndex + 1,
      }).catch(() => undefined);
      // Recheck stop intent, autostart setting, and target identity right after async audit write.
      if (!canAdmitRecovery()) return;
      await this.startWithPolicy({}, true).catch(async (error) => {
        if (this.disposed) return;
        await this.audit('auto-recovery', {
          previousSessionId,
          reason: reason ?? 'disconnect',
          attempt: attemptIndex + 1,
          failed: true,
          error: error instanceof Error ? error.message : String(error),
        }).catch(() => undefined);
      });
    };
    this.autoRecoveryTimer = setTimeout(() => {
      void run();
    }, delayMs);
    this.autoRecoveryTimer.unref?.();
  }
  private reportBackgroundHygieneFailure(error: unknown): void {
    if (this.disposed || isSourceUnavailableError(error) || isNotFoundError(error)) return;
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[copilot] Background session hygiene check failed:', message);
    void this.audit('rollover', {
      automatic: true,
      failed: true,
      stage: 'hygiene-check',
      error: message,
    }).catch(() => undefined);
  }
  private clearAutoRecoveryTimer(): void {
    if (this.autoRecoveryTimer) {
      clearTimeout(this.autoRecoveryTimer);
      this.autoRecoveryTimer = undefined;
    }
  }
  private resetObservedSession(sessionId?: string): void {
    this.observedSessionId = sessionId;
    this.observedCursor = 0;
    this.observedLastActivityMs = undefined;
    this.observedContextFill = null;
    this.observedRecentEvents = [];
    this.observedEventsTruncated = false;
    this.observedActiveAssistantSegment = null;
    this.observedToolIdentities.clear();
    this.observedPlanIdentities.clear();
    this.pendingHardRollover = false;
    this.hardCompactionAttemptedForSessionId = undefined;
  }
  /** Retire this gateway reader without stopping the detached native conversation. */
  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearAutoRecoveryTimer();
    this.clearHygieneTimer();
    this.stopNative?.();
    this.stopNative = undefined;
    this.watchedOwner = undefined;
    await this.reconciling;
    await this.hygieneChecking;
    await this.backgroundArtifactPolling;
    await this.sessionPollQueue;
  }
  private legacyReason(): string {
    return 'A legacy Co-Pilot terminal is still active. Open Terminals; explicitly stop it before starting the native Co-Pilot. Its conversation and archive remain unchanged.';
  }
  private workload(copilotRunning: boolean): CopilotWorkloadSnapshot {
    if (this.workloadOverride) return this.workloadOverride(copilotRunning);
    const fleet = getCachedFleet();
    const resources: WorkloadResourceInput[] = (fleet?.slots ?? []).flatMap((slot) =>
      [...(getActiveResources(slot.slot)?.entries() ?? [])].map(([resourceId, pointer]) => ({
        slotId: slot.slot,
        resourceId,
        pointer,
      })),
    );
    return buildCopilotWorkloadSnapshot({
      runs: getAllRuns(),
      fleet,
      resources,
      copilotRunning,
      localHost: os.hostname().replace(/\.local$/, ''),
    });
  }
  private idleDelivery(now: string): CopilotDelivery {
    return { id: 'none', state: 'idle', requestedAt: now };
  }
  private timestamp(): string {
    return this.now().toISOString();
  }
  private async persist(): Promise<void> {
    if (!this.persisted) return;
    const snapshot = structuredClone(this.persisted);
    await this.store.save(snapshot);
    this.committed = snapshot.session;
    const current = JSON.stringify({ ...snapshot.session, updatedAt: undefined });
    if (current !== this.publishedSession) {
      this.publishedSession = current;
      resourceRevisions.advance({ family: 'copilot', ownerId: 'gateway-copilot' });
    }
  }
  private emitRuntime(): void {
    if (this.committed) this.emit(Events.COPILOT_RUNTIME_UPDATED, { session: this.committed });
  }
  private async audit(
    action: CopilotAuditRecord['action'],
    detail: Record<string, unknown>,
  ): Promise<void> {
    const session = this.persisted?.session;
    if (session)
      await this.store.appendAudit({
        id: randomUUID(),
        ts: this.timestamp(),
        action,
        runtimeId: session.runtimeId,
        safetyTier: session.safetyTier,
        checkout: session.checkout.path,
        branch: session.checkout.branch,
        head: session.checkout.head,
        detail,
      });
  }
}
let runtimeController: CopilotRuntimeController | null = null;
export async function initCopilotRuntime(emit: Emit): Promise<CopilotRuntimeController> {
  runtimeController = new CopilotRuntimeController({ emit });
  await runtimeController.initialize();
  return runtimeController;
}
export function getCopilotRuntime(): CopilotRuntimeController {
  return (runtimeController ??= new CopilotRuntimeController());
}
export function setCopilotRuntimeForTests(controller: CopilotRuntimeController | null): void {
  runtimeController = controller;
}

function isObservationChanged(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'RESOURCE_OBSERVATION_CHANGED';
}

function isNotFoundError(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && 'code' in error && error.code === 'NOT_FOUND',
  );
}

function isBusyNativeError(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && 'code' in error && error.code === 'NATIVE_SESSION_BUSY',
  );
}

function isSourceUnavailableError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === 'NATIVE_SOURCE_UNAVAILABLE',
  );
}

function isActiveNativeTurn(
  info: NativeSessionInfo,
  pendingRequests: readonly NativeSessionEvent[],
  commands: readonly NativeCommandReceipt[] = [],
): boolean {
  return (
    ['starting', 'running', 'waiting', 'closing'].includes(info.state) ||
    pendingRequests.length > 0 ||
    commands.some((command) => command.queued === true || command.state === 'pending')
  );
}

/** The parts of a checkout snapshot a status read reports and a dangerous launch binds. */
function sameCheckout(a: CopilotCheckoutIdentity, b: CopilotCheckoutIdentity): boolean {
  return (
    a.path === b.path &&
    a.branch === b.branch &&
    a.head === b.head &&
    sameDirtyPaths(a.dirtyPaths, b.dirtyPaths)
  );
}

function sameDirtyPaths(
  current: readonly string[],
  approved: readonly string[] | undefined,
): boolean {
  return (
    Array.isArray(approved) &&
    current.length === approved.length &&
    current.every((file, index) => file === approved[index])
  );
}
