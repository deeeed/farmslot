// `native.session.watch.*` methods and the gateway runtime that owns the session watch engine.
import {
  isNativeSessionId,
  Methods,
  NATIVE_SESSION_WATCHES_CHANGED,
  type NativeSessionReadResult,
  type NativeSessionWatchCancelResult,
  type NativeSessionWatchCreateResult,
  type NativeSessionWatchesChangedPayload,
  type NativeSessionWatchListResult,
  normalizeNativeSessionWatchCreate,
  type Principal,
  runDisplayTitle,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { github } from '../integrations/github-client.js';
import { authorizeNativeCaller } from '../methods/native-session.js';
import { onPRRawObservation } from '../methods/pr/raw-cache.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { getRun, getRunWithArchived } from '../runs/store.js';
import { observeRunChanges } from '../runs/store/run-observers.js';
import { nativeRouteOwner } from '../security/native-standalone.js';

import { onSessionLinksSaved } from './session-links.js';
import { SessionWatchEngine, type SessionWatchPorts } from './session-watches.js';
import { defaultSessionWatchesFile, SessionWatchStore } from './session-watches-store.js';

let engine: SessionWatchEngine | undefined;
let stopSessionPruning: (() => void) | undefined;

function gatewayPorts(publish: SessionWatchPorts['publish']): SessionWatchPorts {
  return {
    now: () => Date.now(),
    publish,
    sendWake: (owner, params) => routeNativeExecution(owner, Methods.NATIVE_SESSION_SEND, params),
    readRun: async (runId) => {
      const run = await getRunWithArchived(runId);
      if (!run) return undefined;
      return {
        status: run.status,
        archived: Boolean(run.archivedAt) || !getRun(runId),
        title: runDisplayTitle(run).title,
      };
    },
    readPr: async (repo, number) => {
      const [view, checks] = await Promise.all([
        github.prView(repo, number, ['state']),
        github.prChecks(repo, number, ['bucket']),
      ]);
      return {
        state: typeof view.state === 'string' ? view.state : '',
        buckets: checks.flatMap((check) =>
          typeof check.bucket === 'string' ? [check.bucket] : [],
        ),
      };
    },
  };
}

/** Starts the engine at gateway boot: persisted watches resume, due timers fire, closes prune. */
export function startNativeSessionWatches(
  publish: (event: string, payload: NativeSessionWatchesChangedPayload) => void,
  file = defaultSessionWatchesFile(),
): SessionWatchEngine {
  stopNativeSessionWatches();
  const store = new SessionWatchStore(file);
  engine = new SessionWatchEngine(
    store,
    gatewayPorts((payload) => publish(NATIVE_SESSION_WATCHES_CHANGED, payload)),
    { observeRuns: observeRunChanges, observePrs: onPRRawObservation },
  );
  const started = engine;
  stopSessionPruning = onSessionLinksSaved((record) => {
    if (record.state === 'closed')
      void started
        .pruneSession(record.executionNodeId, record.sessionId, record.ownerPrincipalId)
        .catch((error: unknown) => {
          // The next close observation or restart prunes again; watches never outlive that.
          console.warn(`[session-watches] prune failed for ${record.sessionId}:`, error);
        });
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
async function assertWatchableSession(owner: string, node: string, sessionId: string) {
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
  await assertWatchableSession(owner, input.executionNodeId, input.sessionId);
  return requireEngine().create(owner, input);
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
