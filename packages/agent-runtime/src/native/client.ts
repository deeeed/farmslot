import { AsyncLocalStorage } from 'node:async_hooks';
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, openSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  NativeApprovalMode,
  NativeChatAttachmentInput,
  NativeCommandObservation,
  NativeCommandReceipt,
  NativeContextCompactionRecord,
  NativeContextCompactionRequest,
  NativeConversationCursor,
  NativeConversationUpdate,
  NativeSessionArchiveReceipt,
  NativeSessionAttachmentUploadResult,
  NativeSessionCreateParams,
  NativeSessionEnsureParams,
  NativeSessionInfo,
  NativeSessionReadResult,
  NativeSessionRequester,
  NativeSessionResponse,
  NativeSessionSendResult,
  NativeSessionSteerAllQueuedResult,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';

import type { NativeAttachmentChunkPayload } from './attachments.js';
import { subscribeHost } from './conversation-ipc.js';
import {
  annotateSkewedConversationUpdate,
  annotateSkewedReadOrList,
  findRefreshBusyReasons,
} from './host-drain.js';
import {
  assertNativeHostRuntime,
  NATIVE_HOST_START_TIMEOUT_MS,
  nativeHostRunsCurrentRuntime,
  nativeHostVersionSkew,
  retireIdleNativeHost,
  stopIdleSessionsNativeHost,
} from './host-runtime.js';
import { nativeHostUnavailableError } from './host-unavailable.js';
import { type HostIdentity, type HostRequest, requestHost } from './ipc.js';
import { readJournalOwner } from './journal-owner.js';
import { currentRuntimeBuild, runtimeBuildIdentity } from './runtime-build.js';
import {
  alive,
  privateDirectory,
  privateRootDirectory,
  readJson,
  type RecordedProcess,
  recordedProcessAlive,
} from './storage.js';
import {
  NATIVE_WORKER_CANCEL,
  NATIVE_WORKER_CANCEL_COMMAND,
  NATIVE_WORKER_CLOSE,
  NATIVE_WORKER_COMPACT,
  NATIVE_WORKER_CONFIRM_STOPPED,
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_INTERRUPT,
  NATIVE_WORKER_METHODS,
  NATIVE_WORKER_READ,
  NATIVE_WORKER_RESPOND,
  NATIVE_WORKER_RESUME,
  NATIVE_WORKER_SEND,
  NATIVE_WORKER_STEER,
  NATIVE_WORKER_TRANSFER,
  NATIVE_WORKER_UPLOAD_ATTACHMENT,
  type NativeWorkerCancelResult,
  type NativeWorkerCancelTarget,
  type NativeWorkerFilesystemPolicy,
  type NativeWorkerLaunch,
  type NativeWorkerResumeParams,
  type NativeWorkerTarget,
} from './worker-launch.js';

const passiveHostReads = new AsyncLocalStorage<boolean>();
/** UI/history observation may use an existing host, never start a missing one. */
export function observeExistingNativeHost<T>(read: () => Promise<T>): Promise<T> {
  return passiveHostReads.run(true, read);
}

/**
 * Says which idle live sessions of a host on another runtime must keep it running, as a
 * reason per session id. A service that knows its sessions' callers sets one; without it, a
 * client refreshes only a host whose runners have all stopped.
 */
export type NativeHostRefreshPolicy = (
  sessions: NativeSessionInfo[],
) => Promise<ReadonlyMap<string, string>>;

const requestRefreshPolicies = new AsyncLocalStorage<NativeHostRefreshPolicy>();
/**
 * Runs a request under its caller's own refresh policy: an execution node gets the gateway's
 * release list with each launch, so the policy belongs to that launch, not to the client.
 */
export function withNativeHostRefreshPolicy<T>(
  policy: NativeHostRefreshPolicy,
  run: () => Promise<T>,
): Promise<T> {
  return requestRefreshPolicies.run(policy, run);
}

/**
 * A node's policy for one launch: it may stop only its owner's sessions that the gateway's run
 * census released. Any other live session keeps the host. A session released when the list was
 * sent and claimed by a run before the stop is still stopped; a launch that waited for another
 * refresh is refused rather than use its older list.
 */
export function releasedSessionsPolicy(
  owner: string,
  released: ReadonlySet<string>,
): NativeHostRefreshPolicy {
  return async (sessions) =>
    new Map(
      sessions.flatMap((session): [string, string][] =>
        session.ownerPrincipalId !== owner
          ? [[session.id, 'another owner']]
          : released.has(session.id)
            ? []
            : [[session.id, 'not released by the gateway']],
      ),
    );
}

/**
 * An execution node stops idle runners only under a host's idle-runner fence, and at most this
 * many, so a launch that refreshes its host normally finishes within its gateway's timeout.
 */
export interface NativeIdleStopLimits {
  maxRunners: number;
}

/**
 * How long a host start may take. A new supervisor writes host.json at once, but its host is
 * ready only after it replays every session journal, which takes many seconds on a node with
 * hundreds of them. So a start waits up to `timeoutMs` while that supervisor is alive, and
 * gives up after `noProgressMs` only when no live supervisor has claimed the host.
 */
export interface NativeHostStartLimits {
  timeoutMs: number;
  noProgressMs: number;
  progressMs: number;
}
export const NATIVE_HOST_START_LIMITS: NativeHostStartLimits = {
  timeoutMs: NATIVE_HOST_START_TIMEOUT_MS,
  noProgressMs: 10_000,
  progressMs: 15_000,
};

/** The policy a refresh runs under, and whether it is one launch's own. */
interface RefreshScope {
  policy?: NativeHostRefreshPolicy;
  perLaunch: boolean;
  allowAllIdleRunners?: boolean;
}

/** A launch waited for another refresh; its release list may no longer match the runs. */
const STALE_RELEASE_LIST = 'another refresh ran while this launch waited: retry with a fresh list';

/** How long a busy census answers launches before the host is asked again. */
const NATIVE_REFRESH_BUSY_REUSE_MS = 5_000;

const NATIVE_ADMISSION_METHODS: readonly string[] = [
  'create',
  'ensure',
  NATIVE_WORKER_ENSURE,
  NATIVE_WORKER_RESUME,
  NATIVE_WORKER_TRANSFER,
];

/** Requests that start or change runner work; a refresh never stops a host under one. */
const NATIVE_WORK_METHODS: readonly string[] = [
  ...NATIVE_ADMISSION_METHODS,
  'send',
  'steer',
  'steerAllQueued',
  'setApprovalMode',
  NATIVE_WORKER_SEND,
  NATIVE_WORKER_STEER,
  NATIVE_WORKER_COMPACT,
];

/** The same client is usable by gateway and execution-node services. */
export class NativeSessionClient {
  readonly root: string;
  private starting?: Promise<HostIdentity>;
  private refreshPolicy?: NativeHostRefreshPolicy;
  private refreshing?: Promise<{ refreshed: boolean; busy: string[] }>;
  /** A refresh that found the host busy, reused briefly so launches don't re-census it each time. */
  private lastBusy?: { at: number; hostPid: number; result: { refreshed: false; busy: string[] } };
  /** Requests adding work that are on their way to the host; any of them holds a refresh. */
  private inFlight = 0;
  /** Journal file name to owner: each journal's first line is read once. */
  private readonly journalOwners = new Map<string, string>();
  /** Whether this process runs older code than its checkout, rechecked at most every 5 s. */
  private checkoutChecked?: { at: number; older: boolean };
  /**
   * @param checkoutBuild The runtime build in the checkout on disk, which a new host would run.
   */
  constructor(
    root = currentFarmPaths('node').state.nativeSessions,
    readonly executionNodeId = 'local',
    private readonly checkoutBuild: () => string = runtimeBuildIdentity,
    private readonly idleStopLimits?: NativeIdleStopLimits,
    private readonly hostStartLimits: NativeHostStartLimits = NATIVE_HOST_START_LIMITS,
  ) {
    this.root = resolve(root);
    // This process's build is read now, before a checkout update can change the files under it.
    currentRuntimeBuild();
  }
  /** Public target metadata only; never starts a host or exposes its IPC credential. */
  metadata() {
    let supportsStandaloneDelegation = true;
    let supportsWorkerCompaction = true;
    let hostUpdatePending = false;
    const file = join(this.root, 'host.json');
    if (existsSync(file) && existsSync(join(this.root, 'ready.json'))) {
      try {
        const host = readJson<HostIdentity>(file);
        this.assertHostNode(host);
        if (alive(host.pid) && existsSync(host.socket)) {
          supportsStandaloneDelegation = host.supportsStandaloneDelegation === true;
          supportsWorkerCompaction = host.supportsWorkerCompaction === true;
          hostUpdatePending = !nativeHostRunsCurrentRuntime(host);
        }
      } catch {
        // Corrupt private metadata must not leak credential-bearing JSON parse errors.
        throw Object.assign(new Error('Native host metadata is unavailable'), {
          code: 'NATIVE_SOURCE_UNAVAILABLE',
        });
      }
    }
    return {
      homeDirectory: homedir(),
      supportsStandaloneDelegation,
      supportsWorkerCompaction,
      ...(hostUpdatePending ? { hostUpdatePending: true } : {}),
    };
  }
  workerStateDirectory(owner: string, sessionId: string): string {
    return join(this.root, 'workers', createHash('sha256').update(owner).digest('hex'), sessionId);
  }
  prepareWorkerState(owner: string, sessionId: string): string {
    const state = this.workerStateDirectory(owner, sessionId);
    privateRootDirectory(this.root);
    for (const directory of [join(this.root, 'workers'), resolve(state, '..'), state])
      privateDirectory(directory);
    return state;
  }
  subscribe(
    owner: string,
    id: string,
    after: NativeConversationCursor | undefined,
    deliver: (update: NativeConversationUpdate) => void,
    leaseId?: string,
    generation?: string,
  ) {
    const host = this.existingHost();
    if (host.conversationStreaming !== 1)
      throw Object.assign(new Error('Native host upgrade required for conversation streaming'), {
        code: 'NATIVE_SOURCE_UNAVAILABLE',
      });
    const skewed = !nativeHostRunsCurrentRuntime(host);
    return subscribeHost(
      host,
      { method: 'subscribe', owner, id, after, leaseId, generation },
      skewed ? (update) => deliver(annotateSkewedConversationUpdate(update, true)) : deliver,
    );
  }
  async inspect(owner: string, id: string): Promise<NativeSessionInfo> {
    const host = this.existingHost();
    if (host.conversationStreaming !== 1)
      throw new Error('Native host upgrade required for passive session metadata');
    const result = await requestHost<NativeSessionInfo>(host, { method: 'inspect', owner, id });
    return annotateSkewedReadOrList('inspect', result, !nativeHostRunsCurrentRuntime(host));
  }
  async commandStatus(
    owner: string,
    id: string,
    commandId: string,
    waitForAcceptance = false,
  ): Promise<NativeCommandObservation> {
    const host = this.existingHost();
    if (host.conversationStreaming !== 1)
      throw new Error('Native host upgrade required for passive command receipts');
    return requestHost(host, { method: 'commandStatus', owner, id, commandId, waitForAcceptance });
  }
  /**
   * Run retention: move settled sessions' journals out of startup replay. Never starts or
   * refreshes a host; a host without the capability is reported unavailable, to retry later.
   */
  async archiveSessions(owner: string, ids: string[]): Promise<NativeSessionArchiveReceipt[]> {
    const host = this.existingHost();
    if (!host.supportsSessionArchive)
      throw Object.assign(new Error('Native host upgrade required for session archive'), {
        code: 'NATIVE_SOURCE_UNAVAILABLE',
      });
    return requestHost(host, { method: 'archiveSessions', owner, ids });
  }
  private existingHost(): HostIdentity {
    const file = join(this.root, 'host.json');
    if (!existsSync(file))
      throw Object.assign(new Error('Native host unavailable; refresh it from the login context'), {
        code: 'NATIVE_SOURCE_UNAVAILABLE',
      });
    const host = readJson<HostIdentity>(file);
    this.assertHostNode(host);
    if (!existsSync(join(this.root, 'ready.json')) || !alive(host.pid) || !existsSync(host.socket))
      throw Object.assign(new Error('Native host unavailable; refresh it from the login context'), {
        code: 'NATIVE_SOURCE_UNAVAILABLE',
      });
    return host;
  }

  private async host(): Promise<HostIdentity> {
    privateRootDirectory(this.root);
    if (this.starting) return this.starting;
    const current = this.recordedHost();
    if (current?.ready) return current.host;
    // A supervisor that is still starting owns the host: wait for it rather than spawn a
    // duplicate. If it stops before ready, start a host of our own in the time left, so the
    // whole call stays within one start timeout.
    const deadline = Date.now() + this.hostStartLimits.timeoutMs;
    this.starting = current?.starting
      ? this.waitForReady(undefined, deadline).catch((error: unknown) => {
          if (this.recordedHost()?.starting) throw error;
          return this.start(deadline);
        })
      : this.start(deadline);
    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }
  /**
   * The host.json host while its PID runs: `ready` once it accepts requests, else `starting`
   * while the supervisor that wrote it still runs with its recorded start identity and has not
   * failed a stop. A bare PID can belong to another process after a reboot or a kill.
   * `confirmed` caches identities checked within one wait, so polling skips `ps`.
   */
  private recordedHost(
    confirmed?: Set<string>,
  ): { host: HostIdentity; ready: boolean; starting: boolean } | undefined {
    const path = join(this.root, 'host.json');
    if (!existsSync(path)) return undefined;
    const host = readJson<HostIdentity>(path);
    this.assertHostNode(host);
    if (!alive(host.pid)) return undefined;
    const ready = existsSync(join(this.root, 'ready.json')) && existsSync(host.socket);
    return { host, ready, starting: !ready && this.supervisorStarting(host.pid, confirmed) };
  }
  private supervisorStarting(pid: number, confirmed?: Set<string>): boolean {
    const ownerFile = join(this.root, 'lock', 'owner.json');
    if (!existsSync(ownerFile)) return false;
    const owner = readJson<RecordedProcess>(ownerFile);
    if (owner.pid !== pid || this.stopFailed()) return false;
    const key = `${owner.pid}:${owner.identity ?? ''}`;
    if (confirmed?.has(key)) return true;
    if (!recordedProcessAlive(owner)) return false;
    confirmed?.add(key);
    return true;
  }
  /** A failed stop keeps its supervisor alive with readiness withdrawn; it never becomes ready. */
  private stopFailed(): boolean {
    const cleanupFile = join(this.root, 'cleanup.json');
    if (!existsSync(cleanupFile)) return false;
    const cleanup = readJson<{ state: string; hostPid?: number }>(cleanupFile);
    if (cleanup.state !== 'unknown') return false;
    // A record left by an earlier host does not describe the current one.
    const workerFile = join(this.root, 'worker.json');
    return !existsSync(workerFile) || readJson<RecordedProcess>(workerFile).pid === cleanup.hostPid;
  }
  private assertHostNode(host: HostIdentity) {
    if ((host.executionNodeId ?? 'local') !== this.executionNodeId)
      throw new Error('Native state directory belongs to another execution node');
  }
  private async start(
    deadline = Date.now() + this.hostStartLimits.timeoutMs,
  ): Promise<HostIdentity> {
    privateRootDirectory(this.root);
    // No time left: do not leave a detached supervisor behind a call that has already failed.
    if (Date.now() >= deadline) throw nativeHostUnavailableError(join(this.root, 'host.log'));
    const child = this.spawnSupervisor();
    let spawnError: Error | undefined;
    let exited = false;
    child.on('error', (error) => {
      spawnError = error;
    });
    child.once('exit', () => {
      exited = true;
    });
    return this.waitForReady(
      {
        failed: () => {
          if (spawnError) throw spawnError;
          // A clean exit can hand off to another supervisor still starting. An abnormal
          // exit of our child cannot become ready.
          return exited && child.exitCode !== 0;
        },
      },
      deadline,
    );
  }
  /** Starts a detached supervisor for this home; its host replays the journals, then listens. */
  protected spawnSupervisor(): ChildProcess {
    // A prebuilt CLI snapshot runs the .js built beside each source: start the supervisor from
    // its source with TSX, as when this module itself runs from source.
    const running = fileURLToPath(import.meta.url);
    const source = running.endsWith('.ts') || existsSync(running.replace(/\.js$/, '.ts'));
    const entry = fileURLToPath(new URL(`./supervisor.${source ? 'ts' : 'js'}`, import.meta.url));
    const args = source
      ? ['--import', import.meta.resolve('tsx'), entry, this.root]
      : [entry, this.root];
    const log = openSync(join(this.root, 'host.log'), 'a', 0o600);
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ['ignore', log, log],
      env: { ...process.env, FARMSLOT_NATIVE_EXECUTION_NODE_ID: this.executionNodeId },
    });
    closeSync(log);
    child.unref();
    return child;
  }
  /**
   * Waits for a ready host until `deadline`. While a supervisor is starting it (see
   * `recordedHost`) the wait logs progress; otherwise it ends after the no-progress bound. With
   * no child of ours (`own` undefined), that supervisor stopping ends it at once.
   */
  private async waitForReady(
    own: { failed: () => boolean } | undefined,
    deadline: number,
  ): Promise<HostIdentity> {
    const { noProgressMs, progressMs } = this.hostStartLimits;
    const started = Date.now();
    const confirmed = new Set<string>();
    let nextProgress = started + progressMs;
    while (Date.now() < deadline) {
      if (own?.failed()) break;
      const current = this.recordedHost(confirmed);
      if (current?.ready) return current.host;
      const starting = current?.starting === true;
      if (!starting && (!own || Date.now() - started >= noProgressMs)) break;
      if (starting && current && Date.now() >= nextProgress) {
        nextProgress += progressMs;
        console.warn(
          `Waiting for native host supervisor ${current.host.pid} to become ready (${Math.round((Date.now() - started) / 1000)}s; see ${join(this.root, 'host.log')})`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw nativeHostUnavailableError(join(this.root, 'host.log'));
  }
  /** Explicit lifecycle operation. Deployment invokes it from the login/GUI context. */
  async warm(): Promise<void> {
    const host = await this.host();
    if (nativeHostRunsCurrentRuntime(host)) return;
    const { refreshed, busy } = await this.refreshStaleHost();
    if (!refreshed) throw this.skew(host, busy);
    assertNativeHostRuntime(await this.host());
  }

  /** Lets idle live sessions be stopped for a refresh, except those the policy keeps. */
  setRefreshPolicy(policy: NativeHostRefreshPolicy): void {
    this.refreshPolicy = policy;
  }

  /**
   * Refresh a running host on another runtime, so new launches get the current one. It is
   * retired once its runners have all stopped, or, under a refresh policy, when every live
   * session is idle and the policy keeps none: those runners are stopped, their journals kept,
   * and the next host reports them for resume. Returns the sessions that keep it running.
   * Never starts a host. Concurrent callers share one refresh. A launch's own `policy` never
   * shares one: if another refresh runs, it waits and is refused, since its list may be stale.
   * A call without one (warm, or the client's policy) joins whichever refresh runs, a launch's
   * included; no caller today mixes the two on one client.
   */
  refreshStaleHost(
    policy?: NativeHostRefreshPolicy,
    options?: { allowAllIdleRunners?: boolean },
  ): Promise<{ refreshed: boolean; busy: string[] }> {
    if (policy) return this.refreshUnder(policy, options);
    this.refreshing ??= this.refreshOnce({
      policy: this.refreshPolicy,
      perLaunch: false,
      allowAllIdleRunners: options?.allowAllIdleRunners,
    }).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  /** A refresh under one launch's own policy, from a fresh census, never another's result. */
  private async refreshUnder(
    policy: NativeHostRefreshPolicy,
    options?: { allowAllIdleRunners?: boolean },
  ): Promise<{ refreshed: boolean; busy: string[] }> {
    if (this.refreshing) {
      // A refresh's outcome belongs to the caller that asked for it; a failure only ends this wait.
      while (this.refreshing) await this.refreshing.catch(() => undefined);
      return { refreshed: false, busy: [STALE_RELEASE_LIST] };
    }
    this.refreshing = this.refreshOnce({
      policy,
      perLaunch: true,
      allowAllIdleRunners: options?.allowAllIdleRunners,
    }).finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  /** The running host's sessions whose runner is still live, for every owner; never starts one. */
  liveSessions(): Promise<NativeSessionInfo[]> {
    return this.liveSessionsOf(this.existingHost());
  }

  private async liveSessionsOf(host: HostIdentity): Promise<NativeSessionInfo[]> {
    const directory = join(this.root, 'sessions');
    const names = existsSync(directory)
      ? (await readdir(directory)).filter((name) => name.endsWith('.journal'))
      : [];
    const present = new Set(names);
    for (const name of this.journalOwners.keys())
      if (!present.has(name)) this.journalOwners.delete(name);
    for (const name of names)
      if (!this.journalOwners.has(name)) {
        const owner = await readJournalOwner(join(directory, name));
        if (owner) this.journalOwners.set(name, owner);
      }
    const live: NativeSessionInfo[] = [];
    for (const owner of new Set(names.map((name) => this.journalOwners.get(name))))
      if (owner)
        for (const session of await requestHost<NativeSessionInfo[]>(host, {
          method: 'list',
          owner,
        }))
          if (!session.processStopped) live.push(session);
    return live;
  }

  /**
   * This service runs code older than its own checkout (updated, not yet restarted): a new host
   * would start from the checkout and be skewed too. Hashing the checkout takes about 10 ms.
   */
  private olderThanCheckout(): boolean {
    const now = Date.now();
    if (!this.checkoutChecked || now - this.checkoutChecked.at >= NATIVE_REFRESH_BUSY_REUSE_MS)
      this.checkoutChecked = { at: now, older: this.checkoutBuild() !== currentRuntimeBuild() };
    return this.checkoutChecked.older;
  }

  /** The version-skew error, saying when the host is refreshed. */
  private skew(host: HostIdentity, busy: readonly string[], capability?: string): Error {
    // The capability a launch lacks too; the host it is refreshed to has it.
    const lacks = capability
      ? ` ${capability.replace(/; existing sessions remain (?:available|readable)$/, '')}.`
      : '';
    if (this.olderThanCheckout())
      return nativeHostVersionSkew(
        host,
        [],
        'This service runs older code than its checkout: restart it to take the new runtime and refresh the host.' +
          lacks,
      );
    const refreshes = this.idleStopLimits
      ? 'A launch refreshes it once every live session is idle and released by the gateway, and a node start once every runner has stopped.'
      : this.refreshPolicy
        ? 'It is refreshed at a later launch or service restart once no live session is busy.'
        : 'It is refreshed when its service next starts, once every runner has stopped.';
    return nativeHostVersionSkew(host, busy, refreshes + lacks);
  }

  private async refreshOnce(scope: RefreshScope): Promise<{ refreshed: boolean; busy: string[] }> {
    const { policy } = scope;
    let host: HostIdentity;
    try {
      host = this.existingHost();
    } catch (error) {
      // No running host: the next launch starts the current runtime.
      if (error instanceof Error && 'code' in error && error.code === 'NATIVE_SOURCE_UNAVAILABLE')
        return { refreshed: false, busy: [] };
      throw error;
    }
    if (nativeHostRunsCurrentRuntime(host)) return { refreshed: false, busy: [] };
    if (
      !scope.perLaunch &&
      this.lastBusy?.hostPid === host.pid &&
      Date.now() - this.lastBusy.at < NATIVE_REFRESH_BUSY_REUSE_MS
    )
      return this.lastBusy.result;
    // Stopping the host helps nothing: its replacement would be skewed too. The skew error
    // says to restart the service.
    if (this.olderThanCheckout()) return { refreshed: false, busy: [] };
    // A request adding work is already on its way: stopping now could cut it off. It ends
    // soon, so this answer is not reused like a census.
    if (this.inFlight)
      return { refreshed: false, busy: [`${this.inFlight} request(s) on their way to the host`] };
    if (await retireIdleNativeHost(this.root, host)) return { refreshed: true, busy: [] };
    if (!policy) return { refreshed: false, busy: [] };
    const live = await this.liveSessionsOf(host);
    const busy = await findRefreshBusyReasons(host, live, await policy(live));
    if (busy.length) return this.busy(host, busy, scope);
    if (this.idleStopLimits) {
      // The unfenced stop of an older host relies on this process's admission lock alone, and a
      // restarted node can't see launches the host still holds from before. The fence itself
      // checks busy state, not this census: such a launch finishing between the two leaves an
      // idle session the list didn't release, and it is stopped too.
      if (!host.supportsIdleRunnerUpgrade)
        return this.busy(
          host,
          [
            'the host predates the idle-runner fence: close its idle sessions, or refresh it by hand',
          ],
          scope,
        );
      const { maxRunners } = this.idleStopLimits;
      if (!scope.allowAllIdleRunners && live.length > maxRunners)
        return this.busy(
          host,
          [
            `${live.length} idle runner${live.length === 1 ? '' : 's'}, more than the ${maxRunners} a launch may stop: close some, or refresh the host by hand`,
          ],
          scope,
        );
    }
    const stopped = await stopIdleSessionsNativeHost(this.root, host, live.length);
    if (stopped.stopped) return { refreshed: true, busy: [] };
    return this.busy(
      host,
      stopped.busy.length ? stopped.busy : ['the host process identity could not be verified'],
      scope,
    );
  }

  /** A busy result; only a census under the client's policy answers later launches for 5 s. */
  private busy(
    host: HostIdentity,
    busy: string[],
    scope: RefreshScope,
  ): { refreshed: false; busy: string[] } {
    const result = { refreshed: false as const, busy };
    if (!scope.perLaunch) this.lastBusy = { at: Date.now(), hostPid: host.pid, result };
    return result;
  }

  private async call<T>(request: HostRequest): Promise<T> {
    const passive = request.method === 'list' || passiveHostReads.getStore() === true;
    if (passive) return this.dispatch<T>(request, this.existingHost(), []);
    // Reads, interrupts, closes and answers add no work; they never wait for a refresh.
    if (!NATIVE_WORK_METHODS.includes(request.method))
      return this.dispatch<T>(request, await this.host(), []);
    let host: HostIdentity | undefined;
    const requestPolicy = requestRefreshPolicies.getStore();
    const policy = requestPolicy ?? this.refreshPolicy;
    // A node checks every launch first: one without a list is refused without counting itself,
    // so it never holds the refresh of a launch that carries one.
    if ((policy || this.idleStopLimits) && NATIVE_ADMISSION_METHODS.includes(request.method)) {
      // A launch checks the host before it counts itself: it never goes to an old host, so
      // it must not hold that host's refresh, nor another launch's. A refresh's outcome
      // belongs to the caller that asked for it, so its error is not this launch's; the
      // launch reads the host again below.
      const waited = this.refreshing !== undefined;
      while (this.refreshing) await this.refreshing.catch(() => undefined);
      host = await this.host();
      if (!nativeHostRunsCurrentRuntime(host)) {
        if (!policy) return this.dispatch<T>(request, host, []);
        // A launch's own list predates the refresh it waited for: refuse it rather than use it.
        if (requestPolicy && waited) return this.dispatch<T>(request, host, [STALE_RELEASE_LIST]);
        const refresh = await this.refreshStaleHost(requestPolicy);
        // A stopped or vanished host is replaced by a current one; a skewed host refuses
        // before any request reaches it.
        host = await this.host();
        if (!nativeHostRunsCurrentRuntime(host))
          return this.dispatch<T>(request, host, refresh.busy);
      }
    }
    // A refresh that ran while this request waited may have stopped the host read above.
    if (await this.enterWork()) host = undefined;
    try {
      return await this.dispatch<T>(request, host ?? (await this.host()), []);
    } finally {
      this.inFlight -= 1;
    }
  }

  /**
   * Count a request that adds work, once no refresh is deciding: the count is taken in the
   * same tick the wait ends, so a refresh that starts later sees it and leaves the host alone.
   * Returns whether it waited for a refresh.
   */
  private async enterWork(): Promise<boolean> {
    const waited = this.refreshing !== undefined;
    // A refresh's outcome belongs to the caller that asked for it; a failure only ends this wait.
    while (this.refreshing) await this.refreshing.catch(() => undefined);
    this.inFlight += 1;
    return waited;
  }

  /** What the host lacks for this request, as the error to raise. */
  private missingCapability(request: HostRequest, host: HostIdentity): string | undefined {
    if (
      (request.method === 'setApprovalMode' ||
        ('params' in request &&
          'approvalMode' in request.params &&
          request.params.approvalMode !== undefined)) &&
      !host.supportsApprovalMode
    )
      return 'Native host upgrade required for per-session approval modes';
    if (
      'params' in request &&
      'profileId' in request.params &&
      request.params.profileId &&
      !host.supportsProfiles
    )
      return 'Native host upgrade required for account profiles; existing sessions remain available';
    if (
      request.method === NATIVE_WORKER_RESUME &&
      request.params.relocation &&
      !host.supportsWorkerRelocation
    )
      return 'Native host upgrade required for worker relocation';
    if (
      (request.method === NATIVE_WORKER_RESUME ||
        (request.method === NATIVE_WORKER_CANCEL && request.resumeCommandId)) &&
      !host.supportsWorkerResumeFence
    )
      return 'Native host upgrade required for durable worker resume cancellation';
    if (NATIVE_WORKER_METHODS.includes(request.method) && !host.supportsWorkers)
      return 'Native host upgrade required for worker launch configuration; existing sessions remain available';
    if (request.method === 'ensure' && !host.supportsEnsure)
      return 'Native host upgrade required for idempotent creation; existing sessions remain available';
    if (request.method === NATIVE_WORKER_CONFIRM_STOPPED && !host.supportsWorkerStopAttestation)
      return 'Native host upgrade required for explicit stopped-process confirmation; existing sessions remain readable';
    if (
      'params' in request &&
      'resultSchema' in request.params &&
      request.params.resultSchema &&
      !host.supportsStructuredResults
    )
      return 'Native host upgrade required for schema-bound review results';
    if ('requester' in request && request.requester && !host.supportsStandaloneDelegation)
      return 'Native host upgrade required for standalone requester attribution';
    if (
      (request.method === 'uploadAttachment' ||
        request.method === NATIVE_WORKER_UPLOAD_ATTACHMENT ||
        ('attachments' in request && Boolean(request.attachments?.length))) &&
      !host.supportsAttachments
    )
      return 'Native host upgrade required for multimodal chat attachments';
    if (request.method === 'close' && request.ifIdle && !host.supportsGuardedClose)
      return 'Native host upgrade required for idle-guarded session close';
    if (
      ['create', 'ensure', NATIVE_WORKER_ENSURE, NATIVE_WORKER_RESUME].includes(request.method) &&
      host.conversationStreaming !== 1
    )
      return 'Native host upgrade required for conversation streaming before launching new work';
    return undefined;
  }

  private async dispatch<T>(
    request: HostRequest,
    host: HostIdentity,
    busy: readonly string[],
  ): Promise<T> {
    const missing = this.missingCapability(request, host);
    // A launch to a host on another runtime is refused as skew, which its refresh fixes, even
    // when that host also lacks a capability the launch needs.
    if (NATIVE_ADMISSION_METHODS.includes(request.method) && !nativeHostRunsCurrentRuntime(host))
      throw this.skew(host, busy, missing);
    if (missing) throw new Error(missing);
    const result = await requestHost<T>(host, request);
    if ('params' in request && request.params.profileId) {
      const session = result as NativeSessionInfo;
      if (
        session.profileId !== request.params.profileId ||
        session.accountContextId !== request.params.accountContextId
      )
        throw new Error('Native host returned a different account profile binding');
    }
    return annotateSkewedReadOrList(request.method, result, !nativeHostRunsCurrentRuntime(host));
  }
  create(
    owner: string,
    params: NativeSessionCreateParams,
    requester?: NativeSessionRequester,
    executable?: string,
  ) {
    if (params.executionNodeId !== undefined && params.executionNodeId !== this.executionNodeId)
      throw new Error('Native session targets another execution node');
    return this.call<NativeSessionInfo>({
      method: 'create',
      owner,
      params,
      requester,
      ...(executable ? { executable } : {}),
    });
  }
  ensure(
    owner: string,
    params: NativeSessionEnsureParams,
    requester?: NativeSessionRequester,
    executable?: string,
    environment?: Readonly<Record<string, string>>,
  ) {
    if (params.executionNodeId !== undefined && params.executionNodeId !== this.executionNodeId)
      throw new Error('Native session targets another execution node');
    return this.call<NativeSessionInfo>({
      method: 'ensure',
      owner,
      params,
      requester,
      ...(executable ? { executable } : {}),
      ...(environment && Object.keys(environment).length > 0
        ? { environment: { ...environment } }
        : {}),
    });
  }
  ensureWorker(owner: string, params: NativeSessionEnsureParams, launch: NativeWorkerLaunch) {
    if (params.executionNodeId !== undefined && params.executionNodeId !== this.executionNodeId)
      throw new Error('Native worker targets another execution node');
    return this.call<NativeSessionInfo>({ method: NATIVE_WORKER_ENSURE, owner, params, launch });
  }
  resumeWorker(owner: string, params: NativeWorkerResumeParams, launch: NativeWorkerLaunch) {
    if (params.executionNodeId !== undefined && params.executionNodeId !== this.executionNodeId)
      throw new Error('Native worker targets another execution node');
    return this.call<NativeSessionInfo>({ method: NATIVE_WORKER_RESUME, owner, params, launch });
  }
  private workerTarget(target: NativeWorkerTarget) {
    if (target.executionNodeId !== undefined && target.executionNodeId !== this.executionNodeId)
      throw new Error('Native worker targets another execution node');
    return { id: target.sessionId, generation: target.generation, leaseId: target.leaseId };
  }
  transferWorker(
    owner: string,
    target: NativeWorkerTarget,
    launch: NativeWorkerLaunch,
    previousFilesystemPolicy?: NativeWorkerFilesystemPolicy,
  ) {
    return this.call<NativeSessionInfo>({
      method: NATIVE_WORKER_TRANSFER,
      owner,
      ...this.workerTarget(target),
      launch,
      ...(previousFilesystemPolicy ? { previousFilesystemPolicy } : {}),
    });
  }
  sendWorker(
    owner: string,
    target: NativeWorkerTarget,
    commandId: string,
    text: string,
    attachments?: NativeChatAttachmentInput[],
  ) {
    return this.call<NativeSessionSendResult>({
      method: NATIVE_WORKER_SEND,
      owner,
      ...this.workerTarget(target),
      commandId,
      text,
      ...(attachments?.length ? { attachments } : {}),
    });
  }
  uploadAttachmentWorker(
    owner: string,
    target: NativeWorkerTarget,
    attachment: NativeAttachmentChunkPayload,
  ) {
    return this.call<NativeSessionAttachmentUploadResult>({
      method: NATIVE_WORKER_UPLOAD_ATTACHMENT,
      owner,
      ...this.workerTarget(target),
      attachment,
    });
  }
  compact(owner: string, target: NativeWorkerTarget, compaction: NativeContextCompactionRequest) {
    const worker = this.workerTarget(target);
    if (!this.metadata().supportsWorkerCompaction)
      return Promise.resolve<NativeContextCompactionRecord>({
        operationId: compaction.operationId,
        lineageId: compaction.lineageId,
        packetDigest: compaction.packetDigest,
        nativeSessionId: compaction.nativeSessionId,
        focusSha256: createHash('sha256').update(compaction.focus).digest('hex'),
        status: 'unsupported',
        requestedAt: new Date().toISOString(),
        reason: 'Native host does not support structured context compaction',
      });
    return this.call<NativeContextCompactionRecord>({
      method: NATIVE_WORKER_COMPACT,
      owner,
      ...worker,
      compaction,
    });
  }
  steerWorker(
    owner: string,
    target: NativeWorkerTarget,
    commandId: string,
    text: string,
    attachments?: NativeChatAttachmentInput[],
  ) {
    return this.call<NativeSessionSendResult>({
      method: NATIVE_WORKER_STEER,
      owner,
      ...this.workerTarget(target),
      commandId,
      text,
      ...(attachments?.length ? { attachments } : {}),
    });
  }
  cancelCommandWorker(owner: string, target: NativeWorkerTarget, commandId: string) {
    return this.call<NativeCommandReceipt>({
      method: NATIVE_WORKER_CANCEL_COMMAND,
      owner,
      ...this.workerTarget(target),
      commandId,
    });
  }
  closeWorker(owner: string, target: NativeWorkerTarget) {
    return this.call<NativeSessionInfo>({
      method: NATIVE_WORKER_CLOSE,
      owner,
      ...this.workerTarget(target),
    });
  }
  interruptWorker(owner: string, target: NativeWorkerTarget) {
    return this.call<void>({
      method: NATIVE_WORKER_INTERRUPT,
      owner,
      ...this.workerTarget(target),
    });
  }
  confirmWorkerStopped(owner: string, target: NativeWorkerTarget) {
    return this.call<NativeSessionInfo>({
      method: NATIVE_WORKER_CONFIRM_STOPPED,
      owner,
      ...this.workerTarget(target),
    });
  }
  cancelWorker(owner: string, target: NativeWorkerCancelTarget) {
    if (target.executionNodeId !== undefined && target.executionNodeId !== this.executionNodeId)
      throw new Error('Native worker targets another execution node');
    return this.call<NativeWorkerCancelResult>({
      method: NATIVE_WORKER_CANCEL,
      owner,
      id: target.sessionId,
      generation: target.generation,
      leaseId: target.leaseId,
      sourceLeaseId: target.sourceLeaseId,
      resumeCommandId: target.resumeCommandId,
    });
  }
  respondWorker(
    owner: string,
    target: NativeWorkerTarget,
    requestId: string,
    response: NativeSessionResponse,
  ) {
    return this.call<void>({
      method: NATIVE_WORKER_RESPOND,
      owner,
      ...this.workerTarget(target),
      requestId,
      response,
    });
  }
  list(owner: string) {
    if (!existsSync(join(this.root, 'host.json')) && !existsSync(join(this.root, 'sessions')))
      return Promise.resolve([]);
    return this.call<NativeSessionInfo[]>({ method: 'list', owner });
  }
  read(owner: string, id: string, after?: number, limit?: number) {
    return this.call<NativeSessionReadResult>({ method: 'read', owner, id, after, limit });
  }
  readWorker(
    owner: string,
    id: string,
    leaseId: string,
    after?: number,
    limit?: number,
    generation?: string,
  ) {
    return this.call<NativeSessionReadResult>({
      method: NATIVE_WORKER_READ,
      owner,
      id,
      leaseId,
      generation,
      after,
      limit,
    });
  }
  send(
    owner: string,
    id: string,
    commandId: string,
    text: string,
    attachments?: NativeChatAttachmentInput[],
  ) {
    return this.call<NativeSessionSendResult>({
      method: 'send',
      owner,
      id,
      commandId,
      text,
      ...(attachments?.length ? { attachments } : {}),
    });
  }
  /** An older host refuses this as an unknown method instead of queueing the message. */
  steer(
    owner: string,
    id: string,
    commandId: string,
    text: string,
    attachments?: NativeChatAttachmentInput[],
  ) {
    return this.call<NativeSessionSendResult>({
      method: 'steer',
      owner,
      id,
      commandId,
      text,
      ...(attachments?.length ? { attachments } : {}),
    });
  }
  uploadAttachment(owner: string, id: string, attachment: NativeAttachmentChunkPayload) {
    return this.call<NativeSessionAttachmentUploadResult>({
      method: 'uploadAttachment',
      owner,
      id,
      attachment,
    });
  }
  /** An older host refuses this as an unknown method. */
  cancelCommand(owner: string, id: string, commandId: string) {
    return this.call<NativeCommandReceipt>({ method: 'cancelCommand', owner, id, commandId });
  }
  /** An older host refuses this as an unknown method. */
  editQueued(owner: string, id: string, commandId: string, text: string) {
    return this.call<NativeCommandReceipt>({ method: 'editQueued', owner, id, commandId, text });
  }
  /** An older host refuses this as an unknown method. */
  steerAllQueued(owner: string, id: string, commandIds?: string[]) {
    return this.call<NativeSessionSteerAllQueuedResult>({
      method: 'steerAllQueued',
      owner,
      id,
      ...(commandIds ? { commandIds } : {}),
    });
  }
  respond(owner: string, id: string, requestId: string, response: NativeSessionResponse) {
    return this.call<void>({ method: 'respond', owner, id, requestId, response });
  }
  setApprovalMode(owner: string, id: string, approvalMode: NativeApprovalMode) {
    return this.call<NativeSessionInfo>({ method: 'setApprovalMode', owner, id, approvalMode });
  }
  rename(owner: string, id: string, name: string | null) {
    return this.call<NativeSessionInfo>({ method: 'rename', owner, id, name });
  }
  interrupt(owner: string, id: string) {
    return this.call<void>({ method: 'interrupt', owner, id });
  }
  close(owner: string, id: string, options?: { ifIdle?: boolean }) {
    return this.call<void>({
      method: 'close',
      owner,
      id,
      ...(options?.ifIdle ? { ifIdle: true } : {}),
    });
  }
}
