import {
  type AgentContext,
  type AgentContextStatus,
  type AgentRole,
  agentRoleLabel,
  type Run,
} from '@farmslot/protocol';

import { canonicalAgentContextTarget } from '../methods/dispatch/role-target.js';
import { resolveReviewWorkspaceOwner } from '../security/native-worker-owner.js';

import { resolveNativeContext } from './native-context.js';

export function mergeUpsertedAgentContext(input: {
  currentRun: Run;
  existing: AgentContext | undefined;
  effectivePatch: Partial<AgentContext>;
  identityId: string;
  role: AgentRole;
  runId: string;
  slotId: string | null;
  now: string;
  terminalStatuses: ReadonlySet<AgentContextStatus>;
}): AgentContext {
  const {
    currentRun,
    existing,
    effectivePatch,
    identityId,
    role,
    runId,
    slotId,
    now,
    terminalStatuses,
  } = input;
  // A relaunch keeps identity/nudge history but clears stale terminal timestamps.
  // When transitioning FROM a terminal status, clear completedAt so the context
  // restarts cleanly. When transitioning TO a terminal status, preserve any fresh
  // completedAt from the patch (terminal→terminal transitions must not drop it).
  const enteringTerminal = effectivePatch.status && terminalStatuses.has(effectivePatch.status);
  const leavingTerminal =
    existing &&
    terminalStatuses.has(existing.status) &&
    effectivePatch.status &&
    !terminalStatuses.has(effectivePatch.status);
  const existingForMerge =
    existing &&
    (leavingTerminal ||
      (effectivePatch.status && !enteringTerminal && effectivePatch.completedAt === undefined))
      ? { ...existing, completedAt: undefined, lastSignalAt: undefined }
      : existing;
  const {
    id: _ignoredId,
    role: _ignoredRole,
    runId: _ignoredRunId,
    slotId: _ignoredSlotId,
    ...safePatch
  } = effectivePatch;
  const context: AgentContext = {
    label: agentRoleLabel(role),
    status: 'working',
    runner: currentRun.metrics.runner,
    model: currentRun.metrics.model,
    ...existingForMerge,
    ...safePatch,
    id: identityId,
    role,
    runId,
    slotId: currentRun.slotId ?? slotId,
    updatedAt: now,
  };
  if (!context.startedAt) context.startedAt = now;
  return context;
}

export function validateUpsertedAgentContext(
  currentRun: Run,
  role: AgentRole,
  otherContexts: AgentContext[],
  context: AgentContext,
): void {
  if ((context.nativeSession || context.nativeSessionOwner) && context.target)
    throw new Error('A native agent context cannot also have a tmux target');
  if (context.target) canonicalAgentContextTarget(context.target);
  if (
    context.nativeSessionOwner &&
    !resolveNativeContext({ agentContexts: [...otherContexts, context] }, context)
  )
    throw new Error('Native subtask must reference its current same-run worker lease');
  if (
    context.nativeSession?.ownerPrincipalId !== undefined &&
    context.nativeSession.ownerPrincipalId !== currentRun.nativeOwnerPrincipalId
  ) {
    if (currentRun.transport === 'native' || currentRun.nativeOwnerPrincipalId || role !== 'review')
      throw new Error('Native agent context must preserve its run owner');
    resolveReviewWorkspaceOwner(context.nativeSession.ownerPrincipalId);
  }
}
