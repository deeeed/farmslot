import path from 'node:path';

import { NATIVE_WORKTREES_DIR } from '@farmslot/agent-runtime/native/worktree';
import {
  isPrivacyTier,
  Methods,
  type NativeProfileListResult,
  nativeProfilePrivacyBlocker,
  type NativeSessionInfo,
  type NativeSessionReadResult,
  type PrivacyTier,
  type SlotStatus,
} from '@farmslot/protocol';

import { isLocal } from '../core/locality.js';
import { GatewayMethodError } from '../core/method-error.js';
import { loadFleetStatus, loadPoolConfigs, loadProjectConfigs } from '../fleet/state.js';
import { validateNativeRunner } from '../runners/native/manager.js';
import { routeNativeExecution } from '../runners/native/node.js';
import { runnerRequiresAccountResolvedModel } from '../runners/registry.js';

import { nativeModelNodeBlocker } from './native-workspace.js';

function isSameOrChildPath(candidate: string, root: string): boolean {
  const normRoot = path.resolve(root);
  const normCandidate = path.resolve(candidate);
  if (normCandidate === normRoot) return true;
  const rel = path.relative(normRoot, normCandidate);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** The farm slot whose checkout holds `cwd` on that node. */
function slotAround(
  slots: readonly SlotStatus[],
  pools: Awaited<ReturnType<typeof loadPoolConfigs>>,
  cwd: string,
  executionNodeId: string,
): SlotStatus | undefined {
  const hostByMachine = new Map(pools.map((pool) => [pool.machine, pool.host]));
  return slots.find((slot) => {
    const sameNode =
      executionNodeId === 'local'
        ? isLocal(hostByMachine.get(slot.machine), slot.machine)
        : slot.machine === executionNodeId;
    if (!sameNode) return false;
    const slotRoot = slot.repo?.trim();
    return Boolean(slotRoot) && isSameOrChildPath(cwd, slotRoot!);
  });
}

/**
 * The folder whose project rules a session: the one its chat worktree was made from, or its own.
 * The worktree itself is under no slot or project folder, so an unread source is refused.
 */
export function governingFolder(session: Pick<NativeSessionInfo, 'cwd' | 'cwdGit'>): string {
  const source = session.cwdGit?.source;
  if (source) return source;
  if (session.cwd.split('/').includes(NATIVE_WORKTREES_DIR))
    throw new GatewayMethodError(
      'NATIVE_SESSION_ERROR',
      'Unable to verify workspace privacy tier: the folder this worktree was made from is unknown',
    );
  return session.cwd;
}

/** A run in a terminal is no session of the native host, so the host cannot see it. */
async function assertSlotNotWorking(
  session: NativeSessionInfo,
  executionNodeId: string,
): Promise<void> {
  const [fleet, pools] = await Promise.all([loadFleetStatus(false, true), loadPoolConfigs()]);
  const slot = slotAround(fleet.slots, pools, session.cwd, executionNodeId);
  if (slot?.lifecycle === 'busy')
    throw new GatewayMethodError(
      'NATIVE_SESSION_BUSY',
      `Slot ${slot.slot} is in use, so its files stay as they are. Restore them once it is free.`,
    );
}

/**
 * Resolve the project `privacy_tier` governing a session's workspace, when that workspace
 * matches a configured project's slot or worktree root on the session's execution node.
 * Fails closed if project/fleet configuration cannot be read so restrictions are never dropped.
 */
async function resolveWorkspacePrivacyTier(
  sessionCwd: string,
  executionNodeId: string,
): Promise<PrivacyTier | undefined> {
  let fleet: Awaited<ReturnType<typeof loadFleetStatus>>;
  let projects: Awaited<ReturnType<typeof loadProjectConfigs>>;
  let pools: Awaited<ReturnType<typeof loadPoolConfigs>>;
  try {
    [fleet, projects, pools] = await Promise.all([
      loadFleetStatus(false, true),
      loadProjectConfigs(true),
      loadPoolConfigs(),
    ]);
  } catch (err) {
    throw new GatewayMethodError(
      'NATIVE_SESSION_ERROR',
      `Unable to verify workspace privacy tier: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const byProject = new Map(projects.map((project) => [project.name, project]));

  const matchedSlot = slotAround(fleet.slots, pools, sessionCwd, executionNodeId);
  if (matchedSlot) {
    const tier = byProject.get(matchedSlot.project)?.privacyTier;
    if (tier) return tier;
  }

  for (const project of projects) {
    if (
      project.privacyTier &&
      project.worktreeBase &&
      isSameOrChildPath(sessionCwd, project.worktreeBase)
    ) {
      return project.privacyTier;
    }
  }
  return undefined;
}

/**
 * Enforce BOTH any caller-declared `privacyTier` and the workspace project's configured
 * `privacy_tier` before forwarding `native.session.switchProfile` to the execution node.
 * `personal` and `employer` are mutually exclusive; only `local` narrows either tier.
 */
export async function withSwitchProfilePrivacyTier(
  method: string,
  params: Record<string, unknown>,
  sessionCwd: string | undefined,
  executionNodeId: string,
): Promise<Record<string, unknown>> {
  if (method !== Methods.NATIVE_SESSION_SWITCH_PROFILE || !sessionCwd) return params;
  const requestedTier = params.privacyTier;
  if (requestedTier !== undefined && !isPrivacyTier(requestedTier)) {
    throw new GatewayMethodError('INVALID_PARAMS', 'Unknown privacy tier');
  }
  const projectTier = await resolveWorkspacePrivacyTier(sessionCwd, executionNodeId);
  if (!projectTier) return params;

  if (requestedTier && requestedTier !== projectTier) {
    // Only `local` is a strict narrowing of `personal` or `employer`; personal <-> employer conflict.
    if (requestedTier === 'local') return { ...params, privacyTier: 'local' };
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      `Workspace privacy tier "${projectTier}" conflicts with requested tier "${requestedTier}"`,
    );
  }
  return { ...params, privacyTier: requestedTier ?? projectTier };
}

/**
 * A chat continued on another target takes excerpts of its conversation along, so the account it
 * goes to must pass the check a profile switch makes, for the workspace the conversation is from and
 * for the one it goes on in. The gateway reads that profile's scope from its node, and the marker
 * goes no further.
 */
export async function withContinuedSessionPrivacy(
  params: Record<string, unknown>,
  executionNodeId: string,
  {
    listProfiles,
    readSource,
  }: {
    listProfiles: () => Promise<NativeProfileListResult>;
    /** Reads the chat being continued, as its owner. */
    readSource: (sessionId: string) => Promise<Pick<NativeSessionInfo, 'cwd' | 'cwdGit'>>;
  },
  resolveTier: typeof resolveWorkspacePrivacyTier = resolveWorkspacePrivacyTier,
): Promise<Record<string, unknown>> {
  const { continuesSessionId, ...launch } = params;
  if (continuesSessionId === undefined) return params;
  if (typeof continuesSessionId !== 'string' || !continuesSessionId.trim())
    throw new GatewayMethodError('INVALID_PARAMS', 'continuesSessionId must be a session ID');
  if (typeof launch.cwd !== 'string')
    throw new GatewayMethodError('INVALID_PARAMS', 'cwd must be a nonempty string');
  const source = await readSource(continuesSessionId);
  const folder = governingFolder(source);
  const next = launch.cwd === source.cwd ? folder : governingFolder({ cwd: launch.cwd });
  const tiers: PrivacyTier[] = [];
  for (const workspace of new Set([folder, next])) {
    const tier = await resolveTier(workspace, executionNodeId);
    if (tier) tiers.push(tier);
  }
  if (!tiers.length) return launch;
  const profile =
    launch.profileId === undefined
      ? undefined
      : (await listProfiles()).profiles.find(
          (entry) =>
            entry.id === launch.profileId && entry.accountContextId === launch.accountContextId,
        );
  if (launch.profileId !== undefined && !profile)
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      'Native account profile changed; select its current account binding',
    );
  for (const tier of tiers) {
    const blocker = nativeProfilePrivacyBlocker(tier, profile);
    if (blocker) throw new GatewayMethodError('INVALID_PARAMS', blocker);
  }
  return launch;
}

/**
 * The runner must take the new model and effort together, and the session's node must list the
 * model. The request goes on with the setting it was checked against, so the host refuses it when
 * another change came first.
 */
export async function withCheckedSessionModel(
  params: Record<string, unknown>,
  session: Pick<NativeSessionInfo, 'runner' | 'model' | 'effort' | 'profileId'>,
  executionNodeId: string,
): Promise<Record<string, unknown>> {
  const chosen = (value: unknown, current: string | undefined): string | undefined =>
    value === undefined ? current : typeof value === 'string' ? value.trim() : undefined;
  const model = chosen(params.model, session.model);
  const effort = chosen(params.effort, session.effort);
  try {
    validateNativeRunner(session.runner, model, effort);
  } catch (error) {
    throw new GatewayMethodError(
      'INVALID_PARAMS',
      error instanceof Error ? error.message : String(error),
    );
  }
  const checked = {
    ...params,
    expected: { model: session.model ?? null, effort: session.effort ?? null },
  };
  if (typeof params.model !== 'string') return checked;
  // A named profile of a strict account-catalog runner resolves its models at launch.
  if (session.profileId && runnerRequiresAccountResolvedModel(session.runner)) return checked;
  const blocker = await nativeModelNodeBlocker(session.runner, model, executionNodeId);
  if (blocker) throw new GatewayMethodError('INVALID_PARAMS', blocker);
  return checked;
}

/** Checks a request that sets the account or the model a chat goes on with, before its node has it. */
export async function guardNativeSessionTarget(
  method: string,
  params: Record<string, unknown>,
  session: NativeSessionInfo | undefined,
  executionNodeId: string,
  owner: string,
): Promise<Record<string, unknown>> {
  if (method === Methods.NATIVE_SESSION_SET_MODEL && session)
    return withCheckedSessionModel(params, session, executionNodeId);
  if (method === Methods.NATIVE_SESSION_ENSURE)
    return withContinuedSessionPrivacy(params, executionNodeId, {
      listProfiles: async () =>
        (await routeNativeExecution(owner, Methods.NATIVE_PROFILE_LIST, {
          executionNodeId,
        })) as NativeProfileListResult,
      readSource: async (sessionId) => {
        const read = (await routeNativeExecution(owner, Methods.NATIVE_SESSION_READ, {
          executionNodeId,
          sessionId,
          limit: 1,
        })) as NativeSessionReadResult;
        return read.session;
      },
    });
  if (method === Methods.NATIVE_SESSION_RESTORE_FILES && session)
    await assertSlotNotWorking(session, executionNodeId);
  if (method !== Methods.NATIVE_SESSION_SWITCH_PROFILE || !session) return params;
  return withSwitchProfilePrivacyTier(method, params, governingFolder(session), executionNodeId);
}
