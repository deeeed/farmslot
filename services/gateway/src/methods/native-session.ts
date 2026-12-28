import { NativeSessionMethodError } from '@farmslot/agent-runtime/native/service';
import {
  Methods,
  type NativeSessionInfo,
  type NativeSessionListResult,
  normalizeNativeSessionEnv,
  normalizeNativeSessionName,
  type Principal,
} from '@farmslot/protocol';

import { GatewayMethodError } from '../core/method-error.js';
import { recordListedSessions } from '../native-control/session-links-listed.js';
import { publishNativeSessionChange } from '../resources/native-session-changes.js';
import {
  listNativeExecutions,
  resolveNativeExecutionNode,
  routeNativeExecution,
} from '../runners/native/node.js';
import {
  NATIVE_WORKER_READ_METHODS,
  routeNativeWorkerRead,
} from '../runners/native/worker-history.js';
import {
  NATIVE_WORKER_INPUT_METHODS,
  routeNativeWorkerInput,
} from '../runners/native/worker-input.js';
import { noteNativeAccountUsage } from '../runs/account-attribution.js';
import { isAdminPrincipal } from '../security/authorization.js';
import { nativeOwnerCanUseWorkers, requireNativeSessionOwner } from '../security/native-owner.js';
import {
  isStandaloneAdmin,
  nativeRouteOwner,
  standaloneOwner,
  standaloneOwners,
} from '../security/native-standalone.js';
import { currentSessionOriginator } from '../security/work-originator.js';
import { withAdmittedPlanCardClaim } from '../work-graph/plan-cards.js';

import { nativeNodeListDir } from './native-node-dir.js';
import { guardNativeSessionTarget } from './native-session-profile-switch.js';
import { continueNativeWorker } from './native-worker-continuation.js';
import { nativeCatalog } from './native-workspace.js';
import { readExternalNativeWorkspaceFile } from './native-workspace-external.js';
import { scopeNativeWorkspaceResolveParams } from './native-workspace-resolve.js';

/** Settings other clients show for this session, so its list row changes with them. */
const SESSION_SETTING_METHODS: readonly string[] = [
  Methods.NATIVE_SESSION_RENAME,
  Methods.NATIVE_SESSION_SWITCH_PROFILE,
  Methods.NATIVE_SESSION_SET_MODEL,
];

const ownerNameLocks = new Map<string, Promise<unknown>>();

/**
 * Serialize name-claiming mutations per principal scope so concurrent renames or
 * named creates targeting different execution nodes cannot both pass uniqueness
 * checks before either commits.
 */
async function withOwnerNameLock<T>(scopeKey: string, run: () => Promise<T>): Promise<T> {
  const previous = ownerNameLocks.get(scopeKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => gate);
  ownerNameLocks.set(scopeKey, tail);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (ownerNameLocks.get(scopeKey) === tail) {
      ownerNameLocks.delete(scopeKey);
    }
  }
}

async function listOwnedStandaloneSessions(
  actingPrincipal: Principal,
  delegated: boolean,
  principal: string,
): Promise<NativeSessionListResult> {
  if (delegated) {
    const targets = [...standaloneOwners(actingPrincipal).keys()];
    const pages = await Promise.allSettled(
      targets.map(async (executionNodeId) => {
        const owner = standaloneOwner(actingPrincipal, executionNodeId);
        const node =
          executionNodeId === 'local'
            ? undefined
            : resolveNativeExecutionNode(owner, executionNodeId);
        const result = await routeNativeExecution(owner, Methods.NATIVE_SESSION_LIST, {
          executionNodeId,
        });
        return { owner, node, result };
      }),
    );
    const sessions: NativeSessionInfo[] = [];
    const unavailableExecutionNodes: Array<{ executionNodeId: string; message: string }> = [];
    for (const [index, page] of pages.entries()) {
      try {
        if (page.status === 'rejected') throw page.reason;
        const executionNodeId = targets[index];
        const { owner, node, result } = page.value;
        // A fast response is not authority while another target is still pending.
        if (
          standaloneOwner(actingPrincipal, executionNodeId) !== owner ||
          (node && resolveNativeExecutionNode(owner, executionNodeId) !== node)
        )
          throw new GatewayMethodError(
            'NATIVE_SOURCE_UNAVAILABLE',
            'Native target authority changed while listing sessions',
          );
        const inventory = result as NativeSessionListResult;
        recordListedSessions(owner, executionNodeId, inventory.sessions);
        sessions.push(...inventory.sessions.filter((session) => !session.workerManaged));
      } catch (error) {
        unavailableExecutionNodes.push({
          executionNodeId: targets[index],
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
    standaloneOwners(actingPrincipal);
    return { sessions, unavailableExecutionNodes };
  }
  const result = await listNativeExecutions(principal, (node, rows) =>
    recordListedSessions(principal, node, rows),
  );
  return { ...result, sessions: result.sessions.filter((session) => !session.workerManaged) };
}

export function assertValidNativeRouteParams(
  value: unknown,
  allowWorkers: boolean,
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new GatewayMethodError('INVALID_PARAMS', 'Expected native session parameters');
  const params = value as Record<string, unknown>;
  for (const key of [
    'owner',
    'ownerId',
    'ownerPrincipalId',
    'ownerGeneration',
    'requester',
    'requestedByPrincipalId',
    'requestedByPrincipalGeneration',
  ])
    if (key in params)
      throw new GatewayMethodError(
        'INVALID_PARAMS',
        'Native owner and requester attribution are server-derived',
      );
  if (!allowWorkers && params.worker !== undefined)
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Native workspace enrollment does not grant worker controls',
    );
  if ('launch' in params)
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'Worker launch settings are supplied by run dispatch',
    );
  if ('executable' in params)
    throw new GatewayMethodError('INVALID_PARAMS', 'Runner executable is server-derived');
  if ('safeReadRoots' in params) {
    // safeReadRoots is strictly host-trusted (e.g. Co-Pilot bootstrap dirs), never client-supplied.
    const { safeReadRoots: _ignored, ...rest } = params;
    return rest;
  }
  return params;
}

function validateNativeSessionEnvParam(
  method: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  if (
    (method !== Methods.NATIVE_SESSION_CREATE && method !== Methods.NATIVE_SESSION_ENSURE) ||
    params.env === undefined
  )
    return params;
  const parsed = normalizeNativeSessionEnv(params.env);
  if (!parsed.ok) throw new GatewayMethodError('INVALID_PARAMS', parsed.error);
  if (parsed.env === undefined) {
    const rest = { ...params };
    delete rest.env;
    return rest;
  }
  return { ...params, env: parsed.env };
}

function maybeReadExternalWorkspace(
  method: string,
  params: Record<string, unknown>,
  actingPrincipal: Principal,
  allowWorkers: boolean,
): Promise<unknown> | undefined {
  if (method !== Methods.NATIVE_SESSION_WORKSPACE_READ) return undefined;
  if (params.allowExternal !== undefined && typeof params.allowExternal !== 'boolean')
    throw new GatewayMethodError('INVALID_PARAMS', 'allowExternal must be a boolean');
  return params.allowExternal === true
    ? readExternalNativeWorkspaceFile(actingPrincipal, params, allowWorkers)
    : undefined;
}

export function authorizeNativeCaller(actingPrincipal: Principal) {
  const originator = currentSessionOriginator();
  if (originator.kind !== 'principal')
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Native workspace requires an authenticated owner',
    );
  if (actingPrincipal.id !== originator.principalId)
    throw new GatewayMethodError(
      'AUTH_FORBIDDEN',
      'Native caller authority does not match its owner',
    );
  return nativeOwnerCanUseWorkers(actingPrincipal);
}

async function assertCopilotApprovalModeAllowed(
  method: string,
  params: Record<string, unknown>,
  sessionId: string,
  executionNodeId: string,
): Promise<void> {
  if (method !== Methods.NATIVE_SESSION_SET_APPROVAL_MODE || params.approvalMode !== 'bypass')
    return;
  const { getCopilotRuntime } = await import('../copilot-runtime/controller.js');
  const runtime = getCopilotRuntime();
  await runtime.initialize();
  const copilot = runtime.currentSession();
  if (
    copilot?.nativeSession?.sessionId === sessionId &&
    (copilot.nativeSession.executionNodeId ?? 'local') === executionNodeId &&
    copilot.safetyTier !== 'dangerous'
  )
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'Use the Co-Pilot dangerous-start confirmation to change its tool policy',
    );
}

export async function nativeSessionRoute(
  method: string,
  value: unknown,
  actingPrincipal: Principal,
  emit: (event: string, payload: unknown) => void = () => {},
): Promise<unknown> {
  const allowWorkers = authorizeNativeCaller(actingPrincipal);
  if (method === Methods.NATIVE_SESSION_CONTINUE_WORKER)
    return continueNativeWorker(value, actingPrincipal, allowWorkers);
  try {
    const validated = validateNativeSessionEnvParam(
      method,
      assertValidNativeRouteParams(value, allowWorkers),
    );
    const scoped =
      method === Methods.NATIVE_SESSION_WORKSPACE_RESOLVE
        ? await scopeNativeWorkspaceResolveParams(actingPrincipal, validated, allowWorkers)
        : undefined;
    const params = scoped?.params ?? validated;
    const admit = scoped?.admit ?? ((result: unknown) => result);
    const externalRead = maybeReadExternalWorkspace(method, params, actingPrincipal, allowWorkers);
    if (externalRead) return await externalRead;
    // Pinned worker routes validate the stored owner and the caller's supervision authority.
    if (params.worker !== undefined && NATIVE_WORKER_INPUT_METHODS.includes(method))
      return await routeNativeWorkerInput(method, params, emit);
    if (params.worker !== undefined && NATIVE_WORKER_READ_METHODS.includes(method))
      return admit(await routeNativeWorkerRead(method, params));
    if (params.worker !== undefined)
      throw new GatewayMethodError('INVALID_PARAMS', 'Worker control requires its pinned route');
    const delegated = isStandaloneAdmin(actingPrincipal);
    const principal = delegated ? actingPrincipal.id : requireNativeSessionOwner();
    if (method === Methods.NATIVE_SESSION_CATALOG)
      return {
        ...(await nativeCatalog(principal, allowWorkers, delegated ? actingPrincipal : undefined)),
        sessionTargets: true,
        newWorktrees: true,
        fileRestore: true,
      };
    if (method === Methods.NATIVE_NODE_LIST_DIR)
      return await nativeNodeListDir(params, actingPrincipal);
    if (method === Methods.NATIVE_SESSION_LIST && params.executionNodeId === undefined) {
      return await listOwnedStandaloneSessions(actingPrincipal, delegated, principal);
    }
    const executionNodeId =
      typeof params.executionNodeId === 'string' ? params.executionNodeId : 'local';
    const owner = nativeRouteOwner(actingPrincipal, executionNodeId);
    let validatedName: string | undefined;
    if (method === Methods.NATIVE_SESSION_RENAME) {
      if (!('name' in params))
        throw new GatewayMethodError('INVALID_PARAMS', 'name must be a string or null');
      const parsed = normalizeNativeSessionName(params.name);
      if (!parsed.ok) throw new GatewayMethodError('INVALID_PARAMS', parsed.error);
      validatedName = parsed.name;
    } else if (
      (method === Methods.NATIVE_SESSION_CREATE || method === Methods.NATIVE_SESSION_ENSURE) &&
      params.name !== undefined
    ) {
      const parsed = normalizeNativeSessionName(params.name);
      if (!parsed.ok) throw new GatewayMethodError('INVALID_PARAMS', parsed.error);
      validatedName = parsed.name;
    }
    let inspectedSession: NativeSessionInfo | undefined;
    if (
      typeof params.sessionId === 'string' &&
      method !== Methods.NATIVE_SESSION_ENSURE &&
      !method.startsWith('native.profile.')
    ) {
      const inspected = (await routeNativeExecution(owner, Methods.NATIVE_SESSION_READ, {
        executionNodeId,
        sessionId: params.sessionId,
        limit: 1,
      })) as import('@farmslot/protocol').NativeSessionReadResult;
      inspectedSession = inspected.session;
      if (inspected.session.workerManaged)
        throw new GatewayMethodError(
          'AUTH_FORBIDDEN',
          allowWorkers
            ? 'Worker-managed sessions require pinned worker controls'
            : 'Native workspace enrollment does not grant worker access',
        );
      await assertCopilotApprovalModeAllowed(method, params, inspected.session.id, executionNodeId);
      if (delegated && standaloneOwner(actingPrincipal, executionNodeId) !== owner)
        throw new GatewayMethodError('AUTH_FORBIDDEN', 'Native target owner changed');
    }
    const requester =
      delegated &&
      [Methods.NATIVE_SESSION_CREATE, Methods.NATIVE_SESSION_ENSURE].some(
        (candidate) => candidate === method,
      )
        ? { principalId: actingPrincipal.id, principalGeneration: actingPrincipal.generation ?? 0 }
        : undefined;
    const isResumeWithoutExplicitName =
      method === Methods.NATIVE_SESSION_CREATE &&
      typeof params.resumeSessionId === 'string' &&
      params.name === undefined;
    const lockScopeKey = delegated ? 'standalone-shared' : principal;
    const executeMutation = async (): Promise<unknown> => {
      let effectiveParams = await guardNativeSessionTarget(
        method,
        params,
        inspectedSession,
        executionNodeId,
        owner,
      );
      if (validatedName !== undefined || isResumeWithoutExplicitName) {
        const targetSessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
        const inventory = await listOwnedStandaloneSessions(actingPrincipal, delegated, principal);
        const targetUnavailable = inventory.unavailableExecutionNodes?.some(
          (node) => node.executionNodeId === executionNodeId,
        );
        if (targetUnavailable) {
          if (validatedName !== undefined) {
            throw new GatewayMethodError(
              'NATIVE_SOURCE_UNAVAILABLE',
              `Cannot verify session name "${validatedName}" uniqueness while target execution node "${executionNodeId}" is unavailable`,
            );
          }
          // When resuming without an explicit name while the target node is unreachable, drop any
          // inherited alias so resuming cannot silently duplicate an active alias on that node.
          effectiveParams = { ...effectiveParams, name: '' };
        } else if (validatedName !== undefined) {
          const collision = inventory.sessions.find(
            (candidate) =>
              !candidate.workerManaged &&
              candidate.state !== 'closed' &&
              candidate.state !== 'failed' &&
              candidate.name === validatedName &&
              !(
                targetSessionId !== undefined &&
                candidate.id === targetSessionId &&
                candidate.executionNodeId === executionNodeId
              ),
          );
          if (collision) {
            throw new GatewayMethodError(
              'INVALID_PARAMS',
              `Session name "${validatedName}" is already in use by active session ${collision.id} on ${collision.executionNodeId}`,
            );
          }
        } else if (isResumeWithoutExplicitName) {
          const previous = inventory.sessions.find(
            (candidate) =>
              candidate.executionNodeId === executionNodeId &&
              candidate.nativeSessionId === params.resumeSessionId &&
              candidate.runner === params.runner,
          );
          if (previous?.name) {
            const crossNodeCollision = inventory.sessions.some(
              (candidate) =>
                !candidate.workerManaged &&
                candidate.state !== 'closed' &&
                candidate.state !== 'failed' &&
                candidate.name === previous.name &&
                !(
                  candidate.id === previous.id &&
                  candidate.executionNodeId === previous.executionNodeId
                ),
            );
            if (crossNodeCollision) {
              effectiveParams = { ...effectiveParams, name: '' };
            }
          }
        }
      }
      if (method === Methods.NATIVE_SESSION_SEND && 'planCardClaim' in effectiveParams) {
        if (!isAdminPrincipal(actingPrincipal)) {
          throw new GatewayMethodError('AUTH_FORBIDDEN', 'Plan card replies require admin access');
        }
        const { planCardClaim, ...forwarded } = effectiveParams;
        return withAdmittedPlanCardClaim(
          {
            claim: planCardClaim,
            commandId: typeof forwarded.commandId === 'string' ? forwarded.commandId : '',
            sessionId: typeof forwarded.sessionId === 'string' ? forwarded.sessionId : '',
            executionNodeId,
          },
          () => routeNativeExecution(owner, method, forwarded, requester),
        );
      }
      return routeNativeExecution(owner, method, effectiveParams, requester);
    };
    // Both sides of a switch are read, so each account keeps exactly the turns it paid for.
    const switching = method === Methods.NATIVE_SESSION_SWITCH_PROFILE;
    if (switching && inspectedSession)
      await noteNativeAccountUsage(executionNodeId, inspectedSession);
    const result =
      validatedName !== undefined || isResumeWithoutExplicitName
        ? await withOwnerNameLock(lockScopeKey, executeMutation)
        : await executeMutation();
    if (delegated && standaloneOwner(actingPrincipal, executionNodeId) !== owner)
      throw new GatewayMethodError('AUTH_FORBIDDEN', 'Native target owner changed');
    const switched = switching && (result as { session?: NativeSessionInfo } | undefined)?.session;
    if (switched) await noteNativeAccountUsage(executionNodeId, switched);
    if (SESSION_SETTING_METHODS.includes(method))
      publishNativeSessionChange(executionNodeId, owner);
    if (
      result &&
      typeof result === 'object' &&
      'session' in result &&
      (result.session as { workerManaged?: boolean })?.workerManaged
    )
      throw new GatewayMethodError(
        'AUTH_FORBIDDEN',
        'Native workspace enrollment does not grant worker access',
      );
    if (method === Methods.NATIVE_SESSION_LIST) {
      const inventory = result as { sessions: Array<{ workerManaged?: boolean }> };
      return {
        ...inventory,
        sessions: inventory.sessions.filter((session) => !session.workerManaged),
      };
    }
    return admit(result);
  } catch (error) {
    throw nativeRouteError(error);
  }
}

const NATIVE_ROUTE_ERROR_CODES = [
  'INVALID_PARAMS',
  'AUTH_FORBIDDEN',
  'NATIVE_SESSION_ERROR',
  'NATIVE_SESSION_BUSY',
  'NATIVE_HOST_VERSION_SKEW',
  'NOT_FOUND',
  'ALREADY_CONSUMED',
  'NATIVE_SOURCE_UNAVAILABLE',
  'NATIVE_PROFILES_UNAVAILABLE',
  'RESOURCE_OBSERVATION_CHANGED',
];

/** Keeps a native host or node error code clients act on; anything else is a session error. */
export function nativeRouteError(error: unknown): GatewayMethodError {
  if (error instanceof NativeSessionMethodError)
    return new GatewayMethodError(error.code, error.message);
  if (error instanceof GatewayMethodError) return error;
  const nodeCode = (error as NodeJS.ErrnoException).code;
  if (nodeCode && NATIVE_ROUTE_ERROR_CODES.includes(nodeCode))
    return new GatewayMethodError(nodeCode, (error as Error).message);
  return new GatewayMethodError('NATIVE_SESSION_ERROR', (error as Error).message);
}
