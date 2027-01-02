// `native.session.watch.*` methods and the gateway runtime that owns the session watch engine.
import {
  isNativeSessionId,
  isRecord,
  Methods,
  NATIVE_SESSION_WATCHES_CHANGED,
  nativeSessionGitHubPrLink,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type NativeSessionWatch,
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
import { onAnyNativeSessionChange } from '../resources/native-session-changes.js';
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
import type { SessionRef } from './session-links-store.js';
import { isBelowSession } from './session-parent-send.js';
import {
  type OwnerEventSender,
  quotaSampleCovers,
  quotaWatchPorts,
} from './session-quota-source.js';
import type { SessionWatchPorts } from './session-watch-ports.js';
import { createMonitoredWatch, readWatchedPr } from './session-watch-pr-source.js';
import { SessionWatchEngine } from './session-watches.js';
import {
  defaultSessionWatchesFile,
  publicWatch,
  SessionWatchStore,
} from './session-watches-store.js';

let engine: SessionWatchEngine | undefined;
let stopSessionPruning: (() => void) | undefined;
let stopQuotaChecks: (() => void) | undefined;

function gatewayPorts(
  runtime: GatewayAuthRuntime,
  sendToOwner: OwnerEventSender,
): SessionWatchPorts {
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
    quota: quotaWatchPorts(runtime, sendToOwner),
  };
}

/** Starts the engine at gateway boot: persisted watches resume, due timers fire, closes prune. */
export function startNativeSessionWatches(
  runtime: GatewayAuthRuntime,
  file = defaultSessionWatchesFile(),
  sendToOwner: OwnerEventSender = () => {},
): SessionWatchEngine {
  stopNativeSessionWatches();
  const store = new SessionWatchStore(file);
  engine = new SessionWatchEngine(store, gatewayPorts(runtime, sendToOwner), {
    observeRun,
    observePrs: onPRRawObservation,
  });
  const started = engine;
  // A failed prune is retried with backoff; the session never receives a wake meanwhile.
  stopQuotaChecks = onAnyNativeSessionChange((node, owner) => started.quota.observe(node, owner));
  stopSessionPruning = onSessionLinksSaved((record) => {
    if (record.state === 'closed')
      started.sessionClosed(record.executionNodeId, record.sessionId, record.ownerPrincipalId);
  });
  engine.start();
  // Chats that stopped while the gateway was away are found once at start.
  for (const { executionNodeId, ownerPrincipalId, state } of sessionLinks().store.all())
    if (state !== 'closed') started.quota.observe(executionNodeId, ownerPrincipalId);
  return engine;
}

/** A machine's account sample changed; chats waiting on a limit there are looked at again. */
export function noteAccountSample(machine: string): void {
  void engine?.quota.accountSampled(quotaSampleCovers(machine)).catch((error: unknown) => {
    // The scheduled wake still stands; only an earlier one is missed.
    console.warn(`[session-watches] quota sample check failed for ${machine}:`, error);
  });
}

export function stopNativeSessionWatches(): void {
  stopSessionPruning?.();
  stopSessionPruning = undefined;
  stopQuotaChecks?.();
  stopQuotaChecks = undefined;
  engine?.stop();
  engine = undefined;
}

/** Whether a watch will wake this session, one that fired and is still on its way included. */
export function sessionHasActiveWatch(
  { executionNodeId, sessionId }: SessionRef,
  owner: string,
): boolean {
  const watches = engine?.store.forSession(executionNodeId, sessionId) ?? [];
  return watches.some(
    (watch) =>
      watch.ownerPrincipalId === owner &&
      (watch.state === 'active' || Boolean(watch.pendingWakes?.length)),
  );
}

/** Nobody on a node that is away or takes no sessions: the other nodes still list theirs. */
function readableOwner(principal: Principal, node: string): string | undefined {
  try {
    return nativeRouteOwner(principal, node);
  } catch (error) {
    if (error instanceof GatewayMethodError) return undefined;
    throw error;
  }
}

/** The caller's active watches on every session below this one, in one pass over all watches. */
function watchesBelow(root: SessionRef, principal: Principal): NativeSessionWatch[] {
  const owners = new Map<string, string | undefined>();
  const ownerOn = (node: string): string | undefined => {
    if (!owners.has(node)) owners.set(node, readableOwner(principal, node));
    return owners.get(node);
  };
  return requireEngine()
    .store.all()
    .filter(
      (watch) =>
        watch.state === 'active' &&
        isBelowSession(watch, root) &&
        watch.ownerPrincipalId === ownerOn(watch.executionNodeId),
    )
    .map(publicWatch);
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

/** The person's own request to resume at the reset; the gateway reads every other fact itself. */
async function createQuotaWatch(
  params: Record<string, unknown>,
  failedCommandId: unknown,
  principal: Principal,
): Promise<NativeSessionWatchCreateResult> {
  const { sessionId, node } = sessionTarget(params);
  if (typeof failedCommandId !== 'string' || !failedCommandId)
    throw new GatewayMethodError('INVALID_PARAMS', 'failedCommandId is required');
  const owner = nativeRouteOwner(principal, node);
  await assertWatchableSession(owner, node, sessionId);
  const armed = await requireEngine().quota.arm({ owner, node, sessionId }, failedCommandId);
  if (!armed) throw new GatewayMethodError('INVALID_PARAMS', 'Auto-resume is not available');
  return armed;
}

async function quotaStop(
  owner: string,
  node: string,
  sessionId: string,
): Promise<Pick<NativeSessionWatchListResult, 'quotaStop'>> {
  try {
    const stop = await requireEngine().quota.stopOf({ owner, node, sessionId });
    return stop ? { quotaStop: stop } : {};
  } catch (error) {
    // The watches still list without it: an older or offline host cannot say whether a limit applies.
    console.warn(`[session-watches] quota read failed for ${sessionId}: ${String(error)}`);
    return {};
  }
}

async function createWatch(
  value: unknown,
  principal: Principal,
  access: WatchRouteAccess,
): Promise<NativeSessionWatchCreateResult> {
  if (isRecord(value) && isRecord(value.watch) && value.watch.kind === 'quota')
    return createQuotaWatch(value, value.watch.failedCommandId, principal);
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
  const result = await createMonitoredWatch(requireEngine(), owner, input, requester);
  const effectiveSpec = result.watch.spec;
  if (effectiveSpec.kind === 'pr') {
    const ref = { executionNodeId: input.executionNodeId, sessionId: input.sessionId };
    const existing = sessionLinks().store.get(ref);
    if (!existing) {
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
    } else if (existing.ownerPrincipalId === owner) {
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
    const stop = params.includeQuota === true ? await quotaStop(owner, node, sessionId) : {};
    const below =
      params.includeChildren === true
        ? { childWatches: watchesBelow({ executionNodeId: node, sessionId }, principal) }
        : {};
    return { watches, ...below, ...stop } satisfies NativeSessionWatchListResult;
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
