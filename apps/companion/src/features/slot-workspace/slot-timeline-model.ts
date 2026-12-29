import { isPublishApprovalAction, type Run, type RunDecision } from '@farmslot/protocol';
import { runActivityStepStatus, runActivityView } from '@farmslot/review-dispatch';

import { runHasPublishedPr, type RunPullRequest, runPullRequest } from '../../lib/run-pull-request';
import { pipelineFocusIndex } from '../../lib/run-status-display';
import { summarizeSlotWorkspaceGates } from '../../lib/slot-workspace';

import type { SlotConversationMode, UnifiedSlotHudModel } from './unified-slot-hud-model';

export type OrchestratorStageActionId =
  | 'open-pr'
  | 'review-gate'
  | 'review-evidence'
  | 'review-diff'
  | 'talk-agent';

export type OrchestratorStageActionIcon =
  | 'open-outline'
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
  /** Set on `open-pr`. */
  url?: string;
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

/** The run's PR, whose repository only its publication gate may name. */
function timelinePullRequest(run: Run): RunPullRequest | null {
  const ready = run.decisions?.flatMap(({ payload }) =>
    payload?.kind === 'ready' ? [payload] : [],
  );
  // A list row leaves the payload of a resolved gate out, all but its kind.
  const gate = ready?.find(({ repo }) => repo);
  return runPullRequest(run, gate && { repo: gate.repo, prNumber: gate.prNumber });
}

/**
 * Derive stage-aware 1-tap orchestrator actions for an active run's Timeline Overview:
 * 1. Blocked / awaiting human gate -> primary `Review Gate →` + `Talk to Agent` + optional `Evidence`.
 * 2. PR published -> primary `Open PR #N` + the rest as secondary actions.
 * 3. Evidence ready -> primary `Review Evidence (N)` + `Review Diff` + `Talk to Agent`.
 * 4. Autonomously running -> primary `Talk to Agent` + `Diff`.
 */
export function deriveOrchestratorStageActions(
  model: Pick<
    UnifiedSlotHudModel,
    'blockedAlert' | 'hasEvidence' | 'evidenceCount' | 'availableModes'
  >,
  run?: Run | null,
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

  const pr = run ? timelinePullRequest(run) : null;
  const prAction = (emphasis: 'primary' | 'secondary'): OrchestratorStageAction[] =>
    pr
      ? [
          {
            id: 'open-pr',
            label: `Open PR #${pr.number}`,
            emphasis,
            tone: emphasis === 'primary' ? 'accent' : 'neutral',
            icon: 'open-outline',
            url: pr.url,
          },
        ]
      : [];
  // Once the PR is up it is what comes next, so everything else steps back.
  const published = Boolean(run && pr && runHasPublishedPr(run));
  const lead = published ? 'secondary' : 'primary';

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
    return [...actions, ...prAction('secondary')];
  }

  if (published) actions.push(...prAction('primary'));

  if (model.hasEvidence) {
    actions.push({
      id: 'review-evidence',
      label:
        model.evidenceCount > 0 ? `Review Evidence (${model.evidenceCount})` : 'Review Evidence',
      emphasis: lead,
      tone: published ? 'neutral' : 'accent',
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
    return published ? actions : [...actions, ...prAction('secondary')];
  }

  const talk = talkAction(lead);
  if (talk) actions.push(talk);
  actions.push({
    id: 'review-diff',
    label: 'Diff',
    emphasis: 'secondary',
    tone: 'neutral',
    icon: 'git-compare-outline',
  });
  return published ? actions : [...actions, ...prAction('secondary')];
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
  const targetIdx = pipelineFocusIndex(statuses);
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

/** Whether the visuals were already decided on: the publication gate is resolved, or the PR is up. */
function publicationSettled(run: Run): boolean {
  if (runHasPublishedPr(run)) return true;
  const gate = summarizeSlotWorkspaceGates(run).find(
    ({ decision }) => decision.payload?.kind === 'ready',
  );
  return Boolean(gate?.resolved);
}

/**
 * Summarize ready visual evidence items for the 1-tap Timeline preview banner. Null once there is
 * nothing left to decide with them; the evidence stays one tap away in the actions.
 */
export function summarizeTimelineEvidencePreview(
  model: Pick<UnifiedSlotHudModel, 'visualPairCount' | 'evidenceCount' | 'hasEvidence'>,
  evidenceModel?: TimelineEvidenceModelSummary | null,
  run?: Run | null,
): TimelineEvidencePreview | null {
  if (run && publicationSettled(run)) return null;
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

/** What the operator chose, in words: a list row keeps the action's id and drops its label. */
function gateResolution({ actions, resolvedAction }: RunDecision): string {
  const label = actions.find(({ id }) => id === resolvedAction)?.label;
  if (label) return label;
  if (isPublishApprovalAction(resolvedAction)) return 'Approved for publishing';
  const words = resolvedAction?.replace(/[-_]+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Resolved';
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
  if (latest.resolved) {
    const resolution = gateResolution(latest.decision);
    const number = runHasPublishedPr(run) && (timelinePullRequest(run)?.number ?? run.prNumber);
    return {
      title: number ? `Published PR #${number}` : resolution,
      statusLabel: 'Gate resolved',
      tone: 'ok',
      actionLabel: 'Inspect →',
      summary: number ? resolution : latest.title || latest.label,
    };
  }
  return {
    title: latest.title || latest.label,
    statusLabel: 'Gate pending',
    tone: 'warn',
    actionLabel: 'Review →',
    summary: latest.summary?.trim() || null,
  };
}
