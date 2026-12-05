import type { Run } from '@farmslot/protocol';
import { runActivityStepStatus, runActivityView } from '@farmslot/review-dispatch';

import { summarizeSlotWorkspaceGates } from '../../lib/slot-workspace';

import type { SlotConversationMode, UnifiedSlotHudModel } from './unified-slot-hud-model';

export type OrchestratorStageActionId =
  | 'review-gate'
  | 'review-evidence'
  | 'review-diff'
  | 'talk-agent';

export type OrchestratorStageActionIcon =
  | 'warning-outline'
  | 'alert-circle-outline'
  | 'images-outline'
  | 'git-compare-outline'
  | 'chatbubble-ellipses-outline'
  | 'terminal-outline';

export interface OrchestratorStageAction {
  id: OrchestratorStageActionId;
  label: string;
  emphasis: 'primary' | 'secondary';
  tone: 'accent' | 'warn' | 'fail' | 'neutral';
  icon: OrchestratorStageActionIcon;
  talkTarget?: SlotConversationMode;
}

export interface TimelineCurrentStepSummary {
  stepName: string;
  status: string;
  detail: string | null;
}

export interface TimelineEvidencePreview {
  visualCount: number;
  label: string;
}

export interface TimelineGateBanner {
  title: string;
  statusLabel: string;
  tone: 'warn' | 'fail' | 'ok';
  actionLabel: string;
  summary: string | null;
}

/**
 * Derive stage-aware 1-tap orchestrator actions for an active run's Timeline Overview:
 * 1. Blocked / awaiting human gate -> primary `Review Gate →` + `Talk to Agent` + optional `Evidence`.
 * 2. Evidence ready -> primary `Review Evidence (N)` + `Review Diff` + `Talk to Agent`.
 * 3. Autonomously running -> primary `Talk to Agent` + `Diff`.
 */
export function deriveOrchestratorStageActions(
  model: Pick<
    UnifiedSlotHudModel,
    'blockedAlert' | 'hasEvidence' | 'evidenceCount' | 'availableModes'
  >,
  _run?: Pick<Run, 'status' | 'steps'> | null,
): OrchestratorStageAction[] {
  const talkTarget: SlotConversationMode | null = model.availableModes.native
    ? 'native'
    : model.availableModes.terminal
      ? 'terminal'
      : null;

  const talkAction = (emphasis: 'primary' | 'secondary'): OrchestratorStageAction | null => {
    if (!talkTarget) return null;
    return {
      id: 'talk-agent',
      label: 'Talk to Agent',
      emphasis,
      tone: emphasis === 'primary' ? 'accent' : 'neutral',
      icon: talkTarget === 'native' ? 'chatbubble-ellipses-outline' : 'terminal-outline',
      talkTarget,
    };
  };

  const actions: OrchestratorStageAction[] = [];

  if (model.blockedAlert) {
    actions.push({
      id: 'review-gate',
      label: 'Review Gate →',
      emphasis: 'primary',
      tone: model.blockedAlert.tone === 'fail' ? 'fail' : 'warn',
      icon: model.blockedAlert.tone === 'fail' ? 'alert-circle-outline' : 'warning-outline',
    });
    const talk = talkAction('secondary');
    if (talk) actions.push(talk);
    if (model.hasEvidence) {
      actions.push({
        id: 'review-evidence',
        label: model.evidenceCount > 0 ? `Evidence (${model.evidenceCount})` : 'Evidence',
        emphasis: 'secondary',
        tone: 'neutral',
        icon: 'images-outline',
      });
    }
    return actions;
  }

  if (model.hasEvidence) {
    actions.push({
      id: 'review-evidence',
      label:
        model.evidenceCount > 0 ? `Review Evidence (${model.evidenceCount})` : 'Review Evidence',
      emphasis: 'primary',
      tone: 'accent',
      icon: 'images-outline',
    });
    actions.push({
      id: 'review-diff',
      label: 'Review Diff',
      emphasis: 'secondary',
      tone: 'neutral',
      icon: 'git-compare-outline',
    });
    const talk = talkAction('secondary');
    if (talk) actions.push(talk);
    return actions;
  }

  const talk = talkAction('primary');
  if (talk) actions.push(talk);
  actions.push({
    id: 'review-diff',
    label: 'Diff',
    emphasis: 'secondary',
    tone: 'neutral',
    icon: 'git-compare-outline',
  });
  return actions;
}

/**
 * Identify the active/blocking/next pipeline step for the compact Current Progress card.
 */
export function deriveCurrentStepSummary(
  run: Run | null | undefined,
): TimelineCurrentStepSummary | null {
  if (!run) return null;
  const activity = runActivityView(run);
  const steps = (activity?.steps ?? run.steps ?? []).filter((step) => step.status !== 'skipped');
  if (steps.length === 0) return null;

  const statuses = steps.map((step) => runActivityStepStatus(run, step));
  const blockedIdx = statuses.indexOf('blocked');
  const runningIdx = statuses.indexOf('running');
  const failedIdx = statuses.indexOf('failed');
  const pendingIdx = statuses.indexOf('pending');
  const targetIdx =
    blockedIdx >= 0
      ? blockedIdx
      : runningIdx >= 0
        ? runningIdx
        : failedIdx >= 0
          ? failedIdx
          : pendingIdx >= 0
            ? pendingIdx
            : steps.length - 1;
  const step = steps[targetIdx];
  if (!step) return null;

  const stepLabel =
    activity && step.name === activity.nodeId ? activity.label : step.name.replace(/-/g, ' ');
  return {
    stepName: stepLabel,
    status: statuses[targetIdx] ?? step.status,
    detail: step.detail?.trim() || null,
  };
}

export interface TimelineEvidenceModelSummary {
  readonly comparisons: readonly { readonly before?: unknown; readonly after?: unknown }[];
  readonly unassigned: readonly unknown[];
}

/**
 * Summarize ready visual evidence items for the 1-tap Timeline preview banner.
 */
export function summarizeTimelineEvidencePreview(
  model: Pick<UnifiedSlotHudModel, 'visualPairCount' | 'evidenceCount' | 'hasEvidence'>,
  evidenceModel?: TimelineEvidenceModelSummary | null,
): TimelineEvidencePreview | null {
  const comparisonVisuals = evidenceModel
    ? evidenceModel.comparisons.filter((row) => Boolean(row.before || row.after)).length
    : 0;
  const unassignedVisuals = evidenceModel?.unassigned.length ?? 0;
  const modelVisuals = comparisonVisuals + unassignedVisuals;
  const visualCount = Math.max(model.visualPairCount, modelVisuals);

  if (visualCount > 0) {
    return {
      visualCount,
      label: `${visualCount} visual item${visualCount === 1 ? '' : 's'} ready · Tap to review →`,
    };
  }
  if (model.hasEvidence && model.evidenceCount > 0) {
    return {
      visualCount: model.evidenceCount,
      label: `${model.evidenceCount} evidence item${model.evidenceCount === 1 ? '' : 's'} ready · Tap to review →`,
    };
  }
  return null;
}

/**
 * Derive a compact gate status banner when a run has a pending or resolved human gate decision.
 */
export function deriveTimelineGateBanner(
  model: Pick<UnifiedSlotHudModel, 'blockedAlert'>,
  run: Run | null | undefined,
): TimelineGateBanner | null {
  if (model.blockedAlert) {
    return {
      title: model.blockedAlert.reason,
      statusLabel: model.blockedAlert.tone === 'fail' ? 'Blocked' : 'Action needed',
      tone: model.blockedAlert.tone,
      actionLabel: model.blockedAlert.actionLabel,
      summary: null,
    };
  }
  if (!run) return null;
  const gates = summarizeSlotWorkspaceGates(run);
  const latest = gates[0];
  if (!latest) return null;
  return {
    title: latest.title || latest.label,
    statusLabel: latest.resolved ? 'Gate resolved' : 'Gate pending',
    tone: latest.resolved ? 'ok' : 'warn',
    actionLabel: latest.resolved ? 'Inspect →' : 'Review →',
    summary: latest.summary?.trim() || null,
  };
}
