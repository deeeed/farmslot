import type { PendingDecision } from '@farmslot/protocol';

import { groupVisualArtifactPairs } from './artifact-url';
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

export function buildDecisionCardViewModel(decision: PendingDecision) {
  const presentation = presentDecision(decision);
  const diff = formatDiffStat(presentation.diffStat);
  const workspaceTarget: 'retro' | 'ready' | 'review' =
    presentation.kind === 'retrospective'
      ? 'retro'
      : presentation.kind === 'ready'
        ? 'ready'
        : 'review';
  const workspaceOpenLabel =
    presentation.kind === 'result-decision'
      ? 'Open decision'
      : workspaceTarget === 'retro'
        ? 'Open retrospective workspace'
        : workspaceTarget === 'ready'
          ? 'Open ready workspace'
          : 'Open review workspace';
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
    workspaceOpenLabel,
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
