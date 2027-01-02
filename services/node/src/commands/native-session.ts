import path from 'node:path';

import {
  NATIVE_WORKER_METHODS,
  NativeHostKeeper,
  NativeSessionClient,
} from '@farmslot/agent-runtime/native';
import {
  releasedSessionsPolicy,
  withNativeHostRefreshPolicy,
} from '@farmslot/agent-runtime/native/client';
import {
  DEFAULT_NATIVE_HOST_DRAIN_POLL_MS,
  NativeHostDrainMonitor,
} from '@farmslot/agent-runtime/native/host-drain';
import { NATIVE_NODE_REFRESH_MAX_RUNNERS } from '@farmslot/agent-runtime/native/host-runtime';
import {
  isNativeHostUnavailableError,
  NATIVE_HOST_VERSION_SKEW,
} from '@farmslot/agent-runtime/native/host-unavailable';
import {
  canonicalTrustedExecutablesDigest,
  EMPTY_TRUSTED_EXECUTABLES_DIGEST,
  NativeHostObservation,
  type NativeSourceReceipt,
  readsNativeSessions,
} from '@farmslot/agent-runtime/native/observation';
import { validateNativeProfileParams } from '@farmslot/agent-runtime/native/profile-service';
import {
  parseNativeSessionRequester,
  routeNativeSession,
} from '@farmslot/agent-runtime/native/service';
import { routeNativeWorkerSession } from '@farmslot/agent-runtime/native/worker-service';
import {
  NATIVE_SESSION_ARCHIVE,
  NATIVE_SESSION_ARCHIVE_LIMIT,
  type NativeConversationCursor,
  type NativeConversationUpdate,
  type NativeExecutionNodeDeclaration,
  type NativeNodeSessionEnvelope,
  type NodeNativeHostState,
} from '@farmslot/protocol';
import { currentFarmPaths } from '@farmslot/protocol/node/farm-paths';
import { excludeDirFromSpotlight } from '@farmslot/protocol/node/spotlight-exclude';

/** What the daemon sends the gateway on its native behalf: the source receipt and host state. */
export type NativeNodeEvent =
  | { event: 'node.native.observation'; payload: NativeSourceReceipt }
  | { event: 'node.native.host'; payload: NodeNativeHostState };

export interface NativeNodeSessionsOptions {
  drainPollIntervalMs?: number;
  warmAfterDrain?: boolean;
}

/** The daemon owns routing; its detached native host survives daemon/gateway disconnects. */
export class NativeNodeSessions {
  readonly declaration?: NativeExecutionNodeDeclaration;
  private readonly root: string;
  private readonly client: NativeSessionClient;
  private readonly drainMonitor: NativeHostDrainMonitor;
  private readonly keeper: NativeHostKeeper;
  private disposed = false;
  private send?: (message: NativeNodeEvent) => void;
  /** The host state this connection last told the gateway, as JSON. */
  private sentHostState = '';

  constructor(
    machine: string,
    owner = process.env.FARMSLOT_NATIVE_OWNER_PRINCIPAL_ID,
    root = currentFarmPaths('node').state.nativeSessions,
    options: NativeNodeSessionsOptions = {},
  ) {
    this.root = root;
    if (owner?.trim()) {
      if (!machine || machine === 'local')
        throw new Error('Native execution requires a distinct node machine ID');
      this.declaration = {
        ownerPrincipalId: owner.trim(),
        supportsStandaloneDelegation: true,
        supportsApprovalMode: true,
        conversationStreaming: 1,
        supportsEnsure: true,
        supportsWorkers: true,
        supportsWorkerStopAttestation: true,
        supportsStructuredResults: true,
        supportsProfiles: true,
        supportsHostRefresh: true,
        supportsSessionArchive: true,
        supportsAttachments: true,
        supportsRename: true,
        supportsSessionEnv: true,
        supportsSetModel: true,
        supportsWorktrees: true,
        supportsFileRestore: true,
        supportsSessionTask: true,
        supportsExecStdin: true,
        supportsSendGuard: true,
        supportsObservations: true,
        supportsObservationConfiguration: true,
        supportsInitialObservationConfiguration: true,
      };
    }
    // Only fenced idle stops, few enough to finish within the gateway's launch timeout.
    this.client = new NativeSessionClient(
      path.join(root, 'nodes', encodeURIComponent(machine)),
      machine,
      undefined,
      { maxRunners: NATIVE_NODE_REFRESH_MAX_RUNNERS },
    );
    this.drainMonitor = new NativeHostDrainMonitor(this.client, {
      pollIntervalMs: options.drainPollIntervalMs ?? DEFAULT_NATIVE_HOST_DRAIN_POLL_MS,
      warmAfterRetire: options.warmAfterDrain ?? true,
      onArmedChange: () => this.sendHostState(),
      onHostStateChange: () => this.sendHostState(),
    });
    this.keeper = new NativeHostKeeper(this.client);
  }

  get drainMonitorArmed(): boolean {
    return this.drainMonitor.isArmed;
  }

  /** Stop the periodic idle-drain monitor without tearing down active observations. */
  stopDrainMonitor(): void {
    this.drainMonitor.disarm();
  }

  /** Full daemon shutdown cleanup: stops observations, streams, the keeper and the drain monitor. */
  dispose(): void {
    this.disposed = true;
    this.keeper.stop();
    this.drainMonitor.dispose();
    this.stopObservation();
  }

  /** What node.connect declares about native sessions: the declaration and the host's state. */
  registration(): {
    nativeSessions?: NativeExecutionNodeDeclaration;
    nativeHost: NodeNativeHostState;
  } {
    const nativeHost = this.hostState();
    // What this connection declares; a change before its observation starts is pushed then.
    this.send = undefined;
    this.sentHostState = JSON.stringify(nativeHost);
    return { nativeSessions: this.declaration, nativeHost };
  }

  /** Whether the running native host waits to refresh to this node's runtime. */
  hostState(): NodeNativeHostState {
    if (!this.declaration) return {};
    try {
      const metadata = this.client.metadata();
      return metadata.hostUpdatePending
        ? {
            nativeHostSkew: true,
            nativeHostRuntimeVersion: metadata.hostRuntimeVersion,
            nativeHostRuntimeBuild: metadata.hostRuntimeBuild,
            nativeHostEvalCapsuleVersion: metadata.hostEvalCapsuleVersion,
            nativeHostEvalCapsuleIncompatible: metadata.hostEvalCapsuleIncompatible,
          }
        : { nativeHostEvalCapsuleVersion: metadata.hostEvalCapsuleVersion };
    } catch (error) {
      // A host in transition reports no metadata; its next arm or disarm reports the state again.
      if (error instanceof Error && 'code' in error && error.code === 'NATIVE_SOURCE_UNAVAILABLE')
        return {};
      throw error;
    }
  }

  /** Tell the gateway when the host goes stale or refreshes; node.connect sent the state before. */
  private sendHostState(): void {
    if (!this.send) return;
    const payload = this.hostState();
    const json = JSON.stringify(payload);
    if (json === this.sentHostState) return;
    this.sentHostState = json;
    this.send({ event: 'node.native.host', payload });
  }

  /** Arm the drain-on-idle monitor whenever the running host has a pending runtime refresh. */
  private syncDrainMonitorWithHostState(): void {
    try {
      if (this.client.metadata().hostUpdatePending) this.drainMonitor.arm();
      else this.drainMonitor.disarm();
      this.sendHostState();
    } catch (error) {
      // Passive metadata probe may report unavailable during a host transition; never fail callers.
      if (error instanceof Error && 'code' in error && error.code === 'NATIVE_SOURCE_UNAVAILABLE')
        return;
      throw error;
    }
  }

  /**
   * Before registration, refresh only a fully stopped host; a busy host keeps its sessions.
   * From then on, bring the host back whenever it goes away.
   */
  async prepareRuntime(): Promise<void> {
    if (!this.declaration) return;
    await this.warmAtStart();
    if (!this.disposed) this.keeper.start();
  }

  private async warmAtStart(): Promise<void> {
    try {
      await this.client.warm();
      this.syncDrainMonitorWithHostState();
    } catch (error) {
      if (isNativeHostUnavailableError(error)) {
        // The host did not become ready in time. Register anyway: each launch starts or waits
        // for the host itself, and the node must not exit over it.
        const reason = error instanceof Error ? error.message : String(error);
        console.warn(`Native host not ready at node start; registering without it. ${reason}`);
        return;
      }
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== NATIVE_HOST_VERSION_SKEW
      )
        throw error;
      // Keep reads and cleanup available. Arm the drain-on-idle monitor so once every live
      // session finishes its turn and has no queued commands, the stale host retires cleanly.
      console.warn(error.message);
      this.drainMonitor.arm();
    } finally {
      excludeDirFromSpotlight(this.root);
    }
  }

  /** Public target metadata only; never starts a host or exposes its IPC credential. */
  metadata(owner: string) {
    if (!this.declaration || owner !== this.declaration.ownerPrincipalId)
      throw Object.assign(new Error('Native profile is not owned by this principal'), {
        code: 'AUTH_FORBIDDEN',
      });
    return this.client.metadata();
  }

  private streams = new Map<
    string,
    | import('@farmslot/agent-runtime/native/conversation-ipc').NativeConversationConnection
    | undefined
  >();
  private streamEpoch = 0;
  async subscribe(
    id: string,
    owner: string,
    sessionId: string,
    after: NativeConversationCursor | undefined,
    publish: (update: NativeConversationUpdate) => void,
    leaseId?: string,
    generation?: string,
  ) {
    if (!this.declaration || owner !== this.declaration.ownerPrincipalId || this.streams.has(id))
      throw new Error('Invalid native conversation source');
    const epoch = this.streamEpoch;
    this.streams.set(id, undefined);
    try {
      const stream = await this.client.subscribe(
        owner,
        sessionId,
        after,
        publish,
        leaseId,
        generation,
      );
      if (epoch !== this.streamEpoch || !this.streams.has(id)) {
        stream.stop();
        throw new Error('Native conversation connection closed during subscribe');
      }
      this.streams.set(id, stream);
      return stream;
    } catch (error) {
      if (epoch === this.streamEpoch) this.streams.delete(id);
      throw error;
    }
  }
  unsubscribe(id: string): void {
    this.streams.get(id)?.stop();
    this.streams.delete(id);
  }
  stopStreams(): void {
    this.streamEpoch++;
    for (const stream of this.streams.values()) stream?.stop();
    this.streams.clear();
  }

  private observation?: NativeHostObservation;
  private trustedExecutables: Record<string, string> = {};
  private trustedExecutablesDigest = EMPTY_TRUSTED_EXECUTABLES_DIGEST;

  private resolveTrustedExecutable(runner: string): string | undefined {
    const candidate = this.trustedExecutables[runner];
    return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
  }

  private setTrustedExecutables(value: unknown): void {
    const entries =
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.entries(value as Record<string, unknown>)
        : [];
    this.trustedExecutables = Object.fromEntries(
      entries.flatMap(([runner, executable]) =>
        typeof executable === 'string' && executable.trim() ? [[runner, executable.trim()]] : [],
      ),
    );
    this.trustedExecutablesDigest = canonicalTrustedExecutablesDigest(this.trustedExecutables);
  }

  /** Called once by the daemon transport owner, never by an RPC or panel. */
  async startObservation(
    send: (message: NativeNodeEvent) => void,
    initialExecutables?: Record<string, string>,
  ): Promise<void> {
    if (!this.declaration) return;
    this.send = send;
    // A host that refreshed while node.connect was in flight is reported now.
    this.sendHostState();
    this.observation?.stop();
    if (initialExecutables !== undefined) this.setTrustedExecutables(initialExecutables);
    this.observation = new NativeHostObservation(
      this.client,
      this.declaration.ownerPrincipalId,
      (receipt) => send({ event: 'node.native.observation', payload: receipt }),
      undefined,
      undefined,
      (runner) => this.resolveTrustedExecutable(runner),
      this.trustedExecutablesDigest,
    );
    await this.observation.start();
  }

  stopObservation(): void {
    this.stopStreams();
    this.observation?.stop();
  }
  observationReceipt(): NativeSourceReceipt | undefined {
    return this.observation?.current();
  }

  /** Apply trusted runner executables at the observation owner before admitting profile reads. */
  async configureObservation(value: Record<string, unknown>): Promise<NativeSourceReceipt> {
    if (!this.declaration || value.owner !== this.declaration.ownerPrincipalId)
      throw Object.assign(new Error('Native profile is not owned by this principal'), {
        code: 'AUTH_FORBIDDEN',
      });
    if (!this.observation)
      throw Object.assign(new Error('Native source unsupported'), {
        code: 'NATIVE_SOURCE_UNAVAILABLE',
      });
    this.setTrustedExecutables(value.executables);
    const nextDigest = this.trustedExecutablesDigest;
    if (!this.observation.current().ready) {
      await this.observation.setExecutableConfig(nextDigest);
      await this.observation.retry();
      return this.observation.current();
    }
    return this.observation.setExecutableConfig(nextDigest);
  }

  /** Internal envelope only for marked reads; commands retain the original one-attempt route. */
  async routeObserved(value: Record<string, unknown>): Promise<unknown> {
    if (!this.declaration || value.owner !== this.declaration.ownerPrincipalId)
      throw Object.assign(new Error('Native profile is not owned by this principal'), {
        code: 'AUTH_FORBIDDEN',
      });
    const reads: readonly string[] = [
      'native.session.read',
      'native.session.list',
      'native.profile.list',
      'native.profile.status',
      'native.worker.read',
    ];
    if (!reads.includes(String(value.method)))
      throw Object.assign(new Error('Native observation is read-only'), { code: 'INVALID_PARAMS' });
    if (!this.observation)
      throw Object.assign(new Error('Native source unsupported'), {
        code: 'NATIVE_SOURCE_UNAVAILABLE',
      });
    if (!this.observation.current().ready) await this.observation.retry();
    return this.observation.read(
      () => {
        if (value.method === 'native.profile.status') {
          const params = value.params as { profileId?: unknown };
          if (
            !params ||
            typeof params !== 'object' ||
            Array.isArray(params) ||
            typeof params.profileId !== 'string' ||
            !params.profileId.trim()
          )
            throw Object.assign(new Error('Native profile ID required'), {
              code: 'INVALID_PARAMS',
            });
          validateNativeProfileParams(params);
          return this.observation!.profileStatus(params.profileId);
        }
        return this.route(value);
      },
      readsNativeSessions(String(value.method)),
    );
  }

  /** Run retention's archive request; it never starts or refreshes the host. */
  private archive(value: Partial<Record<keyof NativeNodeSessionEnvelope, unknown>>) {
    const ids = (value.params as { sessionIds?: unknown } | undefined)?.sessionIds;
    if (
      value.hostRelease !== undefined ||
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > NATIVE_SESSION_ARCHIVE_LIMIT ||
      !ids.every((id) => typeof id === 'string')
    )
      throw Object.assign(
        new Error(`sessionIds must list 1-${NATIVE_SESSION_ARCHIVE_LIMIT} session IDs`),
        { code: 'INVALID_PARAMS' },
      );
    return this.client.archiveSessions(this.declaration!.ownerPrincipalId, ids as string[]);
  }

  /** A read marked `observe` may use the retained envelope; everything else is routed once. */
  request(params: Record<string, unknown>): Promise<unknown> {
    return params.observe === true ? this.routeObserved(params) : this.route(params);
  }

  /** The gateway's `native.session` request; its fields are checked here. */
  async route(value: Partial<Record<keyof NativeNodeSessionEnvelope, unknown>>): Promise<unknown> {
    if (!this.declaration || value.owner !== this.declaration.ownerPrincipalId)
      throw Object.assign(new Error('Native profile is not owned by this principal'), {
        code: 'AUTH_FORBIDDEN',
      });
    if (typeof value.method !== 'string')
      throw Object.assign(new Error('Native method is required'), { code: 'INVALID_PARAMS' });
    const owner = this.declaration.ownerPrincipalId;
    const method = value.method;
    if (method === NATIVE_SESSION_ARCHIVE) return this.archive(value);
    const executable =
      typeof value.executable === 'string' && value.executable.trim()
        ? value.executable.trim()
        : undefined;
    const executables =
      value.executables &&
      typeof value.executables === 'object' &&
      !Array.isArray(value.executables)
        ? (value.executables as Record<string, unknown>)
        : undefined;
    const resolveExecutable =
      executable || executables
        ? (runner: string) => {
            if (executable) return executable;
            const candidate = executables?.[runner];
            return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
          }
        : undefined;
    const route = () =>
      NATIVE_WORKER_METHODS.includes(method)
        ? routeNativeWorkerSession(this.client, owner, method, value.params)
        : routeNativeSession(
            this.client,
            owner,
            method,
            value.params,
            parseNativeSessionRequester(value.requester),
            executable || resolveExecutable ? { executable, resolveExecutable } : undefined,
          );
    const execute = async () => {
      try {
        const result = await (value.hostRelease === undefined
          ? route()
          : withNativeHostRefreshPolicy(
              releasedSessionsPolicy(owner, new Set(value.hostRelease as string[])),
              route,
            ));
        this.syncDrainMonitorWithHostState();
        return result;
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === NATIVE_HOST_VERSION_SKEW)
          this.drainMonitor.arm();
        throw error;
      }
    };
    if (value.hostRelease === undefined) return execute();
    if (
      !Array.isArray(value.hostRelease) ||
      !value.hostRelease.every((id) => typeof id === 'string')
    )
      throw Object.assign(new Error('hostRelease must be a list of session IDs'), {
        code: 'INVALID_PARAMS',
      });
    // A launch to a host on another runtime refreshes it, stopping only released idle sessions.
    return execute();
  }
}
