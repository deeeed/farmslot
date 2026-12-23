import type { PendingDecision } from '@farmslot/protocol';
import { decisionScreen } from '@farmslot/review-dispatch';

import { groupVisualArtifactPairs } from './artifact-url';
import { opensRunGate } from './decision-kind-label';
import { formatDiffStat, presentDecision } from './decision-presentation';
import { diffArtifactCandidate } from './diff';
import { decisionDisplayTitle } from './run-display';
import { colors } from './theme';
import { decisionWorkspaceNavMeta } from './workspace-nav-meta';

const TONE_COLORS = {
  ok: colors.statusOk,
  warn: colors.statusWarn,
  fail: colors.statusFail,
  info: colors.accent,
} as const;

/** A decision opens in the decision workspace here, which hands only a run's gates to the run. */
export function decisionOpenLabel(decision: PendingDecision): string {
  const { runId, kind } = presentDecision(decision);
  return `${opensRunGate(runId, kind) ? decisionScreen(decision).label : 'Open decision'} →`;
}

export function buildDecisionCardViewModel(decision: PendingDecision) {
  const presentation = presentDecision(decision);
  const diff = formatDiffStat(presentation.diffStat);
  const workspaceTarget: 'retro' | 'ready' | 'review' =
    presentation.kind === 'retrospective'
      ? 'retro'
      : presentation.kind === 'ready'
        ? 'ready'
        : 'review';
  const diffArtifactPath = diffArtifactCandidate(presentation.artifactManifest)?.path ?? null;
  const visualPairs = groupVisualArtifactPairs(
    presentation.artifactManifest,
    (artifact) => artifact.path,
  ).pairs;
  return {
    presentation,
    toneColor: TONE_COLORS[presentation.tone],
    diff,
    workspaceTarget,
    workspaceOpenLabel: decisionOpenLabel(decision),
    diffArtifactPath,
    visualPairs,
    displayTitle: decisionDisplayTitle(decision),
    fullTitle: decisionDisplayTitle(decision, Infinity).title,
    createdTimeLabel: new Date(decision.createdAt).toLocaleTimeString(),
    decisionMeta: decisionWorkspaceNavMeta({
      statusLabel: 'pending',
      artifactCount: presentation.artifactManifest.length,
      diffValue: diff,
      visualPairCount: visualPairs.length,
    }),
  };
}
