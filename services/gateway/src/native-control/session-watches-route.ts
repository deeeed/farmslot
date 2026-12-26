// `native.session.watch.*` methods and the gateway runtime that owns the session watch engine.
import {
  isNativeSessionId,
  Methods,
  NATIVE_SESSION_WATCHES_CHANGED,
  nativeSessionGitHubPrLink,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeSessionWatchCancelResult,
  type NativeSessionWatchCreateResult,
  type NativeSessionWatchListResult,
  normalizeNativeSessionWatchCreate,
  type Principal,
  watchesPrSignals,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { authorizeNativeCaller } from '../methods/native-session.js';
import { onPRRawObservation } from '../methods/pr/raw-cache.js';
import { nativeConversations } from '../resources/native-conversations.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { getRun, getRunWithArchived } from '../runs/store.js';
import { observeRun, runTransition } from '../runs/store/run-observers.js';
import type { GatewayAuthRuntime } from '../security/auth.js';
import { ownerAdminAuthority } from '../security/authorization.js';
import { nativeRouteOwner } from '../security/native-standalone.js';

import {
  attachAfterCommit,
  ensureSessionLinksRecord,
  noteSessionState,
  onSessionLinksSaved,
  sessionLinks,
} from './session-links.js';
import { ensureWatchedPrMonitor, readWatchedPr } from './session-watch-pr-source.js';
import { SessionWatchEngine, type SessionWatchPorts } from './session-watches.js';
import {
  admitWatch,
  defaultSessionWatchesFile,
  SessionWatchStore,
} from './session-watches-store.js';

let engine: SessionWatchEngine | undefined;
let stopSessionPruning: (() => void) | undefined;

function gatewayPorts(runtime: GatewayAuthRuntime): SessionWatchPorts {
  const adminAuthority = ownerAdminAuthority(runtime);
  return {
    now: () => Date.now(),
    // Only the session's admitted viewers hear about it: its owner and delegated readers.
    publish: (watch) =>
      nativeConversations.notifyViewers(
        {
          nodeId: watch.executionNodeId,
          owner: watch.ownerPrincipalId,
          sessionId: watch.sessionId,
        },
        NATIVE_SESSION_WATCHES_CHANGED,
      ),
    sendWake: (owner, params) => routeNativeExecution(owner, Methods.NATIVE_SESSION_SEND, params),
    // `run.get` and `pr.status` are admin methods: the creator must still be that admin identity.
    canRead: (requester) => adminAuthority(requester.principalId, requester.generation),
    sessionClosed: (watch) => {
      const record = sessionLinks().store.get(watch);
      return record?.state === 'closed' && record.ownerPrincipalId === watch.ownerPrincipalId;
    },
    readRun: async (runId) => {
      const run = await getRunWithArchived(runId);
      if (!run) return undefined;
      return runTransition(run, Boolean(run.archivedAt) || !getRun(runId));
    },
    readPr: readWatchedPr,
  };
}

/** Starts the engine at gateway boot: persisted watches resume, due timers fire, closes prune. */
export function startNativeSessionWatches(
  runtime: GatewayAuthRuntime,
  file = defaultSessionWatchesFile(),
): SessionWatchEngine {
  stopNativeSessionWatches();
  const store = new SessionWatchStore(file);
  engine = new SessionWatchEngine(store, gatewayPorts(runtime), {
    observeRun,
    observePrs: onPRRawObservation,
  });
  const started = engine;
  // A failed prune is retried with backoff; the session never receives a wake meanwhile.
  stopSessionPruning = onSessionLinksSaved((record) => {
    if (record.state === 'closed')
      started.sessionClosed(record.executionNodeId, record.sessionId, record.ownerPrincipalId);
  });
  engine.start();
  return engine;
}

export function stopNativeSessionWatches(): void {
  stopSessionPruning?.();
  stopSessionPruning = undefined;
  engine?.stop();
  engine = undefined;
}

function requireEngine(): SessionWatchEngine {
  if (!engine)
    throw new GatewayMethodError('NATIVE_SESSION_WATCHES_UNAVAILABLE', 'Session watches are off');
  return engine;
}

function objectParams(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new GatewayMethodError('INVALID_PARAMS', 'Expected watch parameters');
  return value as Record<string, unknown>;
}

function sessionTarget(params: Record<string, unknown>): { sessionId: string; node: string } {
  if (!isNativeSessionId(params.sessionId))
    throw new GatewayMethodError('INVALID_PARAMS', 'sessionId must be a lowercase session UUID');
  if (params.executionNodeId !== undefined && typeof params.executionNodeId !== 'string')
    throw new GatewayMethodError('INVALID_PARAMS', 'executionNodeId must be a string');
  return { sessionId: params.sessionId, node: params.executionNodeId || 'local' };
}

/** The owner-scoped read proves the session is this owner's, live, and not a task worker. */
async function assertWatchableSession(
  owner: string,
  node: string,
  sessionId: string,
): Promise<NativeSessionInfo> {
  const { session } = (await routeNativeExecution(owner, Methods.NATIVE_SESSION_READ, {
    executionNodeId: node,
    sessionId,
    limit: 1,
  })) as NativeSessionReadResult;
  if (session.ownerPrincipalId !== owner)
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'Session belongs to another principal scope');
  if (session.workerManaged)
    throw new GatewayMethodError('INVALID_PARAMS', 'Task worker sessions take no watches');
  if (session.state === 'closed' || session.state === 'failed')
    throw new GatewayMethodError('INVALID_PARAMS', `Session is ${session.state}`);
  return session;
}

export interface WatchRouteAccess {
  /** Whether the caller may read the method's data, e.g. `run.get` for a run watch. */
  canCall(method: string): boolean;
}

async function createWatch(
  value: unknown,
  principal: Principal,
  access: WatchRouteAccess,
): Promise<NativeSessionWatchCreateResult> {
  const parsed = normalizeNativeSessionWatchCreate(value, Date.now());
  if (!parsed.ok) throw new GatewayMethodError('INVALID_PARAMS', parsed.error);
  const input = parsed.value;
  const owner = nativeRouteOwner(principal, input.executionNodeId);
  const { spec } = input;
  if (spec.kind === 'run') {
    if (!access.canCall(Methods.RUN_GET))
      throw new GatewayMethodError('AUTH_FORBIDDEN', 'Run watches need run read access');
    if (!(await getRunWithArchived(spec.runId)))
      throw new GatewayMethodError('NOT_FOUND', `No run ${spec.runId}`);
  }
  if (spec.kind === 'pr' && !access.canCall(Methods.PR_STATUS))
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'PR watches need PR read access');
  if (watchesPrSignals(spec) && !access.canCall(Methods.PR_WATCH_SUBSCRIBE))
    throw new GatewayMethodError('AUTH_FORBIDDEN', 'PR signal watches need PR monitoring access');
  const session = await assertWatchableSession(owner, input.executionNodeId, input.sessionId);
  const requester = { principalId: principal.id, generation: principal.generation ?? 0 };
  // Admission runs first, so a create over the watch limit never leaves a monitor behind.
  const existing = admitWatch(requireEngine().store, owner, input);
  const admitted = existing?.spec ?? spec;
  const waiting = !existing || existing.state === 'active';
  if (waiting && admitted.kind === 'pr' && watchesPrSignals(admitted))
    await ensureWatchedPrMonitor(requester, admitted.repo, admitted.number);
  const result = await requireEngine().create(owner, input, requester);
  const effectiveSpec = result.watch.spec;
  if (effectiveSpec.kind === 'pr') {
    const ref = { executionNodeId: input.executionNodeId, sessionId: input.sessionId };
    const linked = sessionLinks().store.get(ref);
    if (!linked) {
      const ownedSession = {
        ...session,
        id: input.sessionId,
        executionNodeId: input.executionNodeId,
        ownerPrincipalId: owner,
      };
      try {
        const record = ensureSessionLinksRecord(ownedSession);
        if (record.ownerPrincipalId !== owner) return result;
        if (ownedSession.cwdGit) noteSessionState(ownedSession);
      } catch (error) {
        // Watch is already committed; a link-record write failure only warns.
        console.warn(
          `[session-watches] could not ensure session links for ${input.sessionId}: ${String(error)}`,
        );
      }
      attachAfterCommit(ref, { prs: [nativeSessionGitHubPrLink(effectiveSpec)] });
    } else if (linked.ownerPrincipalId === owner) {
      // Never rewrite lifecycle state or generation on an existing record from the pre-commit snapshot.
      attachAfterCommit(ref, { prs: [nativeSessionGitHubPrLink(effectiveSpec)] });
    }
  }
  return result;
}

export async function nativeSessionWatchRoute(
  method: string,
  value: unknown,
  principal: Principal,
  access: WatchRouteAccess,
): Promise<unknown> {
  authorizeNativeCaller(principal);
  if (method === Methods.NATIVE_SESSION_WATCH_CREATE) return createWatch(value, principal, access);
  const params = objectParams(value);
  if (method === Methods.NATIVE_SESSION_WATCH_LIST) {
    const { sessionId, node } = sessionTarget(params);
    const owner = nativeRouteOwner(principal, node);
    const watches = requireEngine().list(owner, node, sessionId, params.includeInactive === true);
    return { watches } satisfies NativeSessionWatchListResult;
  }
  if (method === Methods.NATIVE_SESSION_WATCH_CANCEL) {
    if (typeof params.watchId !== 'string' || !params.watchId)
      throw new GatewayMethodError('INVALID_PARAMS', 'watchId is required');
    const watch = await requireEngine().cancel(params.watchId, (node) =>
      nativeRouteOwner(principal, node),
    );
    return { watch } satisfies NativeSessionWatchCancelResult;
  }
  throw new GatewayMethodError('METHOD_NOT_FOUND', `Unknown watch method ${method}`);
}
