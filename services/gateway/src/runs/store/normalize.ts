import {
  isTerminalRunStatus,
  normalizeCiActionId,
  normalizeFlowType,
  type Run,
  type RunDecision,
} from '@farmslot/protocol';

import { redactStepOutputCommands } from '../../core/credential-redaction.js';

import {
  backfillLegacySafetyTier,
  inferredRunStartedAt,
  initialAgentContextsForRun,
} from './classification.js';

function normalizeCiDecisionActions(decisions: RunDecision[]): boolean {
  let changed = false;
  for (const decision of decisions) {
    if (decision.resolvedAction) {
      const normalizedAction = normalizeCiActionId(decision.resolvedAction);
      if (decision.resolvedAction !== normalizedAction) {
        decision.resolvedAction = normalizedAction;
        changed = true;
      }
    }
    for (const action of decision.actions ?? []) {
      const normalizedId = normalizeCiActionId(action.id);
      if (action.id !== normalizedId) {
        action.id = normalizedId;
        changed = true;
      }
      if (action.label.includes('merge-main')) {
        action.label = action.label.replace(/merge-main/g, 'update-branch');
        changed = true;
      }
    }
  }
  return changed;
}

function normalizeRetrospectiveDecisionLabels(decisions: RunDecision[]): boolean {
  let changed = false;
  for (const decision of decisions) {
    if (decision.type !== 'retrospective') continue;
    let decisionChanged = false;
    decision.actions = decision.actions.map((action) => {
      if (action.id === 'accept' && action.label !== 'Accept for Learning') {
        decisionChanged = true;
        return { ...action, label: 'Accept for Learning' };
      }
      if (action.id === 'rework' && action.label !== 'Reject Learning') {
        decisionChanged = true;
        return { ...action, label: 'Reject Learning' };
      }
      return action;
    });
    if (decisionChanged) changed = true;
  }
  return changed;
}

function normalizeRunLineageAndLane(run: Run): boolean {
  let changed = false;
  if (run.project === 'farmslot') {
    run.project = 'farmslot-farm';
    changed = true;
  }
  if (!run.familyId) {
    run.familyId = run.id;
    changed = true;
  }
  if (run.parentRunId === undefined) {
    run.parentRunId = null;
    changed = true;
  }
  if (!run.familyRootTicketOrPr) {
    run.familyRootTicketOrPr = run.ticketOrPr;
    changed = true;
  }
  const legacyRun = run as Partial<Pick<Run, 'lane' | 'variant'>>;
  if (!legacyRun.lane) {
    run.lane = run.mode === 'validation' ? 'validation' : 'production';
    changed = true;
  }
  if (legacyRun.variant === undefined) {
    run.variant = null;
    changed = true;
  }
  return changed;
}

function normalizeRuntimeBackfills(run: Run): boolean {
  let changed = false;
  const legacyTier = backfillLegacySafetyTier(run);
  if (legacyTier !== null) {
    run.safetyTier = legacyTier;
    changed = true;
  }
  if (!run.startedAt && !isTerminalRunStatus(run.status)) {
    run.startedAt = inferredRunStartedAt(run);
    changed = true;
  }
  if (run.agentContexts === undefined && !isTerminalRunStatus(run.status)) {
    const agentContexts = initialAgentContextsForRun(run);
    if (agentContexts) {
      run.agentContexts = agentContexts;
      changed = true;
    }
  }
  // Older records stored launch lines with inlined pool credentials.
  for (const step of run.steps ?? []) {
    if (redactStepOutputCommands(step.outputs)) changed = true;
  }
  return changed;
}

/**
 * Migrations applied to any run read from disk. Extracted so archived records get
 * the same treatment as live ones — an archived run loaded without these keeps a
 * missing `familyId`, which groups unrelated backlog items under one undefined
 * family and corrupts delivery lineage.
 *
 * Mutates `run` in place and returns whether anything changed, so callers can decide
 * whether the record needs re-persisting.
 */
export function normalizePersistedRun(run: Run): boolean {
  let changed = false;
  // Healthy waiting is a live monitor projection, never a cached liveness fact.
  if (run.waitingForOperator) {
    delete run.waitingForOperator;
    changed = true;
  }
  // Normalize legacy flow-type names at load so the UI never surfaces a
  // pre-rename value ('feature' → 'dev', 'merge-main' → 'update-branch').
  const normalizedFlow = normalizeFlowType((run as { flowType?: string }).flowType);
  if (run.flowType !== normalizedFlow) {
    run.flowType = normalizedFlow;
    changed = true;
  }
  // Normalize pre-rename CI-watch decision action ids (resolved + pending
  // buttons) so downstream replay/recovery consumers and the UI only ever
  // see the current id/label.
  if (normalizeCiDecisionActions(run.decisions ?? [])) changed = true;
  // Normalize a persisted worker-template filename that still points at the
  // pre-rename template. The 'merge-main.md' template was renamed to
  // 'update-branch.md' in this rename; a legacy run resuming with the old
  // basename would otherwise wedge at write-task against a deleted file.
  if (run.taskTemplate?.fileName?.startsWith('merge-main')) {
    run.taskTemplate.fileName = run.taskTemplate.fileName.replace(/^merge-main/, 'update-branch');
    changed = true;
  }
  if (normalizeRunLineageAndLane(run)) changed = true;
  if (normalizeRetrospectiveDecisionLabels(run.decisions ?? [])) changed = true;
  if (normalizeRuntimeBackfills(run)) changed = true;
  return changed;
}
