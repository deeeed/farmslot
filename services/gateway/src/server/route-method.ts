// route-method.ts — Gateway RPC dispatch boundary for non-run method families

import {
  type BacklogListParams,
  Methods,
  type NodeHealthAllResult,
  type NodeHealthParams,
  type NodeHealthResult,
  type NodesListResult,
  type Principal,
  PROTOCOL_VERSION,
  type TerminalInputParams,
  type WorkGraphCardListParams,
  type WorkGraphGetParams,
  type WorkGraphListRpcParams,
} from '@farmslot/protocol';

import { GatewayInternalError, GatewayMethodError } from '../core/method-error.js';
import { getAllNodes } from '../fleet/machine-registry.js';
import { getAllMachineHealth, getMachineHealth } from '../fleet/node-health.js';
import { gatewayBuild, gatewayPeerVersions } from '../fleet/peer-versions.js';
import { backlogList } from '../methods/backlog.js';
import { dispatchQueueList } from '../methods/dispatch.js';
import { nativeSessionRoute } from '../methods/native-session.js';
import { terminalInput } from '../methods/terminal.js';
import { workGraphCardList, workGraphGet, workGraphList } from '../methods/work-graph.js';
import { nativeSessionCardReceiptsRoute } from '../native-control/session-card-receipts.js';
import { withRunSessionAttribution } from '../native-control/session-links.js';
import { assertRunLead, nativeSessionLinksRoute } from '../native-control/session-links-route.js';
import { searchNativeSessions } from '../native-control/session-links-search.js';
import { nativeSessionOutlineRoute } from '../native-control/session-outline-route.js';
import { attachNativeSessionTask } from '../native-control/session-task.js';
import { updateNativeSessionTmuxLinks } from '../native-control/session-tmux-links.js';
import { nativeSessionWatchRoute } from '../native-control/session-watches-route.js';
import { leaveNodeEnrollment } from '../node-enrollment/service.js';
import { nativeConversations } from '../resources/native-conversations.js';
import { readWorkspaceIndexRoute } from '../resources/workspace-index-read.js';
import { withRunSessionUsageContext } from '../runtime/run-session-usage-context.js';
import { authorizeGatewayMethod, isAdminPrincipal } from '../security/authorization.js';
import { assertNativeWorkerRpcAccess } from '../security/native-worker-access.js';
import { currentSessionPrincipal, runWithSessionOriginator } from '../security/work-originator.js';

import { DOMAIN_ROUTE_HANDLERS } from './routes/index.js';
import { routeMemberMethod } from './routes/member.js';
import { handleNodeConnect } from './routes/node-connect.js';
import { handleResourceObserversReplace } from './routes/observers.js';
import {
  authorizeSourceSelectionsIfPresent,
  createAttestationSession,
  createAuthorizeInteractiveCommand,
  createRunRouteContext,
  type RouteDispatchResult,
  type RouteMethodContext,
  UNHANDLED_ROUTE,
  unsubscribeNativeConversation,
} from './routes/types.js';
import { routeRunMethod } from './run-route.js';

export { forgetTerminalRedraws } from './routes/terminal.js';
export type { RouteMethodContext } from './routes/types.js';

function toNativeHost(
  method: string,
  p: unknown,
  { authRuntime, emit, state }: RouteMethodContext,
): RouteDispatchResult {
  const access = authorizeGatewayMethod(authRuntime, state, method);
  return { handled: true, value: nativeSessionLinksRoute(method, p, access, emit) };
}

function routeNativeSessionMethod(
  method: string,
  p: unknown,
  context: RouteMethodContext,
): RouteDispatchResult {
  switch (method) {
    case Methods.NATIVE_SESSION_CONTINUE_WORKER:
    case Methods.NATIVE_SESSION_CREATE:
    case Methods.NATIVE_SESSION_ENSURE:
    case Methods.NATIVE_SESSION_READ:
    case Methods.NATIVE_SESSION_SET_APPROVAL_MODE:
    case Methods.NATIVE_SESSION_SWITCH_PROFILE:
    case Methods.NATIVE_SESSION_RENAME:
    case Methods.NATIVE_SESSION_LIST:
    case Methods.NATIVE_SESSION_ATTACHMENT_UPLOAD:
    case Methods.NATIVE_SESSION_SEND:
    case Methods.NATIVE_SESSION_RESPOND:
    case Methods.NATIVE_SESSION_INTERRUPT:
    case Methods.NATIVE_SESSION_CANCEL:
    case Methods.NATIVE_SESSION_EDIT_QUEUED:
    case Methods.NATIVE_SESSION_STEER_ALL_QUEUED:
    case Methods.NATIVE_SESSION_CATALOG:
    case Methods.NATIVE_NODE_LIST_DIR:
    case Methods.NATIVE_SESSION_WORKSPACE_LIST:
    case Methods.NATIVE_SESSION_WORKSPACE_READ:
    case Methods.NATIVE_SESSION_WORKSPACE_CHANGES:
    case Methods.NATIVE_SESSION_WORKSPACE_DIFF:
    case Methods.NATIVE_SESSION_WORKSPACE_RESOLVE:
    case Methods.NATIVE_SESSION_TURN_DIFF:
    case Methods.NATIVE_SESSION_CLOSE:
      return toNativeHost(method, p, context);
    default:
      return routeNativeSessionPart(method, p, context);
  }
}

/** Reads and changes of one part of a session, by the node that owns it. */
function routeNativeSessionPart(
  method: string,
  p: unknown,
  context: RouteMethodContext,
): RouteDispatchResult {
  switch (method) {
    case Methods.NATIVE_SESSION_ATTACHMENT_READ:
    case Methods.NATIVE_SESSION_SUBAGENT_READ:
    case Methods.NATIVE_SESSION_WORK_READ:
    case Methods.NATIVE_SESSION_SET_MODEL:
    case Methods.NATIVE_SESSION_RESTORE_FILES:
      return toNativeHost(method, p, context);
    // The gateway knows when the list is out of date, so the read stays here.
    case Methods.NATIVE_SESSION_WORKSPACE_INDEX:
      return {
        handled: true,
        value: readWorkspaceIndexRoute(
          method,
          p,
          authorizeGatewayMethod(context.authRuntime, context.state, method),
        ),
      };
    default:
      return UNHANDLED_ROUTE;
  }
}

function routeNativeControlMethod(
  method: string,
  p: unknown,
  context: RouteMethodContext,
): RouteDispatchResult {
  const { authRuntime, emit, state } = context;
  switch (method) {
    case Methods.GATEWAY_PING:
      return { handled: true, value: { ok: true, serverTimeMs: Date.now() } };
    case Methods.NATIVE_SESSION_SUBSCRIBE:
      return {
        handled: true,
        value: nativeConversations.subscribe(
          state,
          p,
          () => authorizeGatewayMethod(authRuntime, state, method),
          emit,
        ),
      };
    case Methods.NATIVE_SESSION_UNSUBSCRIBE:
      return { handled: true, value: unsubscribeNativeConversation(state, p) };
    case Methods.NATIVE_SESSION_LINKS_UPDATE:
      return {
        handled: true,
        value: nativeSessionLinksRoute(
          method,
          p,
          authorizeGatewayMethod(authRuntime, state, method),
          emit,
        ),
      };
    case Methods.NATIVE_SESSION_TASK_ATTACH:
      return {
        handled: true,
        value: attachNativeSessionTask(p, authorizeGatewayMethod(authRuntime, state, method), emit),
      };
    case Methods.NATIVE_SESSION_CARD_RECEIPTS_GET:
    case Methods.NATIVE_SESSION_CARD_RECEIPTS_UPDATE:
      return {
        handled: true,
        value: nativeSessionCardReceiptsRoute(
          method,
          p,
          authorizeGatewayMethod(authRuntime, state, method),
          emit,
        ),
      };
    case Methods.NATIVE_SESSION_TMUX_LINKS_UPDATE:
      return {
        handled: true,
        value: updateNativeSessionTmuxLinks(
          p,
          authorizeGatewayMethod(authRuntime, state, method),
          emit,
        ),
      };
    case Methods.NATIVE_SESSION_OUTLINE_GET:
    case Methods.NATIVE_SESSION_OUTLINE_UPDATE:
      return {
        handled: true,
        value: nativeSessionOutlineRoute(
          method,
          p,
          authorizeGatewayMethod(authRuntime, state, method),
        ),
      };
    case Methods.NATIVE_SESSION_WATCH_LIST:
    case Methods.NATIVE_SESSION_WATCH_CREATE:
    case Methods.NATIVE_SESSION_WATCH_CANCEL:
      return {
        handled: true,
        value: nativeSessionWatchRoute(
          method,
          p,
          authorizeGatewayMethod(authRuntime, state, method),
          {
            canCall: (read) => {
              try {
                authorizeGatewayMethod(authRuntime, state, read);
                return true;
              } catch {
                // A refused read means the caller may not watch that data; nothing else to recover.
                return false;
              }
            },
          },
        ),
      };
    case Methods.NATIVE_SESSION_SEARCH:
      return {
        handled: true,
        value: searchNativeSessions(p, authorizeGatewayMethod(authRuntime, state, method)),
      };
    case Methods.NATIVE_PROFILE_LIST:
    case Methods.NATIVE_PROFILE_ADD:
    case Methods.NATIVE_PROFILE_STATUS:
    case Methods.NATIVE_PROFILE_REMOVE:
      return {
        handled: true,
        value: nativeSessionRoute(
          method,
          p,
          authorizeGatewayMethod(authRuntime, state, method),
          emit,
        ),
      };
    default:
      return UNHANDLED_ROUTE;
  }
}

// Operator allowlisted reads and node.connect stay statically discoverable at the dispatch boundary.
function routeOperatorAndNodeMethod(
  method: string,
  p: unknown,
  context: RouteMethodContext,
  actingPrincipal: Principal,
): RouteDispatchResult {
  switch (method) {
    case 'node.connect':
      return { handled: true, value: handleNodeConnect(p, context) };
    case Methods.NODE_ENROLLMENT_LEAVE:
      return { handled: true, value: leaveNodeEnrollment(actingPrincipal, context.authRuntime) };
    case Methods.NODES_LIST:
      return {
        handled: true,
        value: {
          nodes: getAllNodes(),
          gatewayProtocolVersion: PROTOCOL_VERSION,
          gatewayCompatibility: gatewayPeerVersions,
          gatewayBuildSha: gatewayBuild.buildSha,
          gatewayBuiltAt: gatewayBuild.builtAt,
          gatewayRuntimeVersion: gatewayPeerVersions.runtimeVersion,
        } satisfies NodesListResult,
      };
    case Methods.NODE_HEALTH: {
      const nhp = p as NodeHealthParams;
      const health = getMachineHealth(nhp.machine);
      if (!health) throw new Error(`No health data for machine: ${nhp.machine}`);
      return { handled: true, value: { health } satisfies NodeHealthResult };
    }
    case Methods.NODE_HEALTH_ALL:
      return {
        handled: true,
        value: { machines: getAllMachineHealth() } satisfies NodeHealthAllResult,
      };
    case Methods.DISPATCH_QUEUE_LIST:
      return { handled: true, value: dispatchQueueList() };
    case Methods.BACKLOG_LIST:
      return { handled: true, value: backlogList((p ?? {}) as BacklogListParams) };
    case Methods.WORK_GRAPH_GET:
      return {
        handled: true,
        value: workGraphGet(p as WorkGraphGetParams, isAdminPrincipal(actingPrincipal)),
      };
    case Methods.WORK_GRAPH_LIST:
      return { handled: true, value: workGraphList((p ?? {}) as WorkGraphListRpcParams) };
    case Methods.WORK_GRAPH_CARD_LIST:
      return { handled: true, value: workGraphCardList(p as WorkGraphCardListParams) };
    default:
      return UNHANDLED_ROUTE;
  }
}

export async function routeMethod(
  method: string,
  params: unknown,
  context: RouteMethodContext,
): Promise<unknown> {
  const { authRuntime, state } = context;
  let actingPrincipal;
  try {
    actingPrincipal = authorizeGatewayMethod(authRuntime, state, method);
  } catch (error) {
    if (error instanceof GatewayMethodError) throw error;
    throw new GatewayInternalError('RPC authorization resolution failed', error);
  }
  // Reserve/commit observer replacement before any asynchronous family dispatch.
  if (method === Methods.RESOURCE_OBSERVERS_REPLACE) {
    return handleResourceObserversReplace(params, actingPrincipal, context);
  }
  return runWithSessionOriginator(actingPrincipal, async () => {
    if (method === Methods.TERMINAL_INPUT) {
      // Reserve arrival order before the asynchronous native ownership checks.
      await terminalInput((params ?? {}) as TerminalInputParams, async () => {
        const current = authorizeGatewayMethod(authRuntime, state, method);
        if (
          current.id !== actingPrincipal.id ||
          (current.generation ?? 0) !== (actingPrincipal.generation ?? 0)
        )
          throw new GatewayMethodError('AUTH_FORBIDDEN', 'Terminal input authority changed');
        await assertNativeWorkerRpcAccess(method, params);
      });
      return { sent: true };
    }
    await assertNativeWorkerRpcAccess(method, params);
    const runId =
      params && typeof params === 'object' && 'runId' in params && typeof params.runId === 'string'
        ? params.runId
        : undefined;
    return withRunSessionUsageContext(runId, method, () =>
      routeAuthorizedMethod(method, params, context, actingPrincipal),
    );
  });
}

async function routeAuthorizedMethod(
  method: string,
  params: unknown,
  context: RouteMethodContext,
  actingPrincipal: Principal,
): Promise<unknown> {
  const { authRuntime, state } = context;
  const p: unknown = params ?? {};
  authorizeSourceSelectionsIfPresent(method, p, authRuntime, state);
  const attestationSession = createAttestationSession(state);
  const authorizeInteractiveCommand = createAuthorizeInteractiveCommand(
    method,
    context,
    attestationSession,
  );
  const runContext = createRunRouteContext(context, attestationSession);
  if (method === Methods.RUN_CREATE || method === Methods.RUN_CREATE_NATIVE) {
    await assertRunLead(p, actingPrincipal);
    return withRunSessionAttribution(currentSessionPrincipal(), p, async (params, origin) => {
      const created = await routeRunMethod(method, params, {
        ...runContext,
        ...(origin ? { verifiedRunOrigin: origin } : {}),
      });
      if (!created.handled) throw new Error(`Unhandled run creation method: ${method}`);
      return created.value;
    });
  }
  const runRoute = await routeRunMethod(method, p, runContext);
  if (runRoute.handled) return runRoute.value;

  const nativeSession = routeNativeSessionMethod(method, p, context);
  if (nativeSession.handled) return nativeSession.value;
  const nativeControl = routeNativeControlMethod(method, p, context);
  if (nativeControl.handled) return nativeControl.value;
  const operatorOrNode = routeOperatorAndNodeMethod(method, p, context, actingPrincipal);
  if (operatorOrNode.handled) return operatorOrNode.value;
  const member = routeMemberMethod(method, p, actingPrincipal);
  if (member.handled) return member.value;

  const handler = DOMAIN_ROUTE_HANDLERS.get(method);
  if (handler) {
    return handler(p, { ...context, method, rawParams: params, authorizeInteractiveCommand });
  }
  throw new Error(`Unknown method: ${method}`);
}
