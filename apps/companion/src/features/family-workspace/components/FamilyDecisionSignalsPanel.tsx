import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { type FamilyObservabilityRunSummary, type RunDecision } from '@farmslot/protocol';

import { type DecisionPresentation } from '../../../lib/decision-presentation';
import { workspaceSignalTargetForDecisionLabel } from '../../../lib/workspace-navigation';
import { TONE_COLORS } from '../family-workspace-model';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import { decisionPresentationForFamilyRun } from './family-workspace-helpers';

const DecisionHighlightChip = React.memo(function DecisionHighlightChip({
  label,
  value,
  tone,
  onOpenArtifacts,
  onOpenCompare,
  onOpenDiff,
}: {
  label: string;
  value: string;
  tone?: DecisionPresentation['tone'];
  onOpenArtifacts: () => void;
  onOpenCompare: () => void;
  onOpenDiff: () => void;
}) {
  const highlightTone = TONE_COLORS[tone ?? 'info'];
  const target = workspaceSignalTargetForDecisionLabel(label);
  const content = (
    <Text style={[styles.familyDecisionChipText, { color: highlightTone }]}>
      {label}: {value}
      {target ? ' ›' : ''}
    </Text>
  );
  if (!target) {
    return (
      <View style={[styles.familyDecisionChip, { borderColor: `${highlightTone}66` }]}>
        {content}
      </View>
    );
  }
  const onPress =
    target === 'diff' ? onOpenDiff : target === 'compare' ? onOpenCompare : onOpenArtifacts;
  return (
    <Pressable
      style={[styles.familyDecisionChip, { borderColor: `${highlightTone}66` }]}
      onPress={onPress}
    >
      {content}
    </Pressable>
  );
});

const DecisionSignalCard = React.memo(function DecisionSignalCard({
  decision,
  presentation,
  onOpenDecision,
  onOpenArtifacts,
  onOpenCompare,
  onOpenDiff,
}: {
  decision: RunDecision;
  presentation: DecisionPresentation;
  onOpenDecision: (decisionId: string) => void;
  onOpenArtifacts: () => void;
  onOpenCompare: () => void;
  onOpenDiff: () => void;
}) {
  const resolved = Boolean(decision.resolvedAt);
  const tone = TONE_COLORS[resolved ? 'ok' : presentation.tone];
  return (
    <Pressable
      style={[styles.familyDecisionCard, { borderLeftColor: tone }]}
      onPress={() => onOpenDecision(decision.id)}
    >
      <View style={styles.focusRetroHeader}>
        <View style={[styles.familyDecisionBadge, { backgroundColor: `${tone}22` }]}>
          <Text style={[styles.familyDecisionBadgeText, { color: tone }]}>
            {resolved ? 'Resolved' : presentation.kindLabel}
          </Text>
        </View>
        <Text style={styles.focusRetroMeta}>
          {presentation.kind === 'retrospective' ? 'Retro' : 'Review'}
        </Text>
      </View>
      <Text style={styles.familyDecisionCardTitle} numberOfLines={2}>
        {presentation.title}
      </Text>
      <Text style={styles.familyDecisionSummary} numberOfLines={2}>
        {presentation.summary || presentation.description}
      </Text>
      {presentation.highlights.length > 0 ? (
        <View style={styles.familyDecisionChipRow}>
          {presentation.highlights.slice(0, 3).map((highlight) => (
            <DecisionHighlightChip
              key={`${decision.id}:${highlight.label}:${highlight.value}`}
              label={highlight.label}
              value={highlight.value}
              tone={highlight.tone}
              onOpenArtifacts={onOpenArtifacts}
              onOpenCompare={onOpenCompare}
              onOpenDiff={onOpenDiff}
            />
          ))}
        </View>
      ) : null}
    </Pressable>
  );
});

export interface FamilyDecisionSignalsPanelProps {
  run: FamilyObservabilityRunSummary;
  onOpenDecision: (decisionId: string) => void;
  onOpenArtifacts: () => void;
  onOpenCompare: () => void;
  onOpenDiff: () => void;
}

export const FamilyDecisionSignalsPanel = React.memo(function FamilyDecisionSignalsPanel({
  run,
  onOpenDecision,
  onOpenArtifacts,
  onOpenCompare,
  onOpenDiff,
}: FamilyDecisionSignalsPanelProps) {
  const decisions = run.decisions ?? [];
  if (decisions.length === 0) return null;
  const cards = [...decisions]
    .sort((left, right) => Number(Boolean(left.resolvedAt)) - Number(Boolean(right.resolvedAt)))
    .slice(0, 3)
    .map((decision) => ({
      decision,
      presentation: decisionPresentationForFamilyRun(run, decision),
    }));

  return (
    <View style={styles.familyDecisionPanel}>
      <View style={styles.focusRetroHeader}>
        <Text style={styles.familyDecisionTitle}>Review / retro signals</Text>
        <Text style={styles.focusRetroMeta}>
          {decisions.length} decision{decisions.length === 1 ? '' : 's'} ·{' '}
          {decisions.filter((decision) => !decision.resolvedAt).length} pending
        </Text>
      </View>
      {cards.map(({ decision, presentation }) => (
        <DecisionSignalCard
          key={decision.id}
          decision={decision}
          presentation={presentation}
          onOpenDecision={onOpenDecision}
          onOpenArtifacts={onOpenArtifacts}
          onOpenCompare={onOpenCompare}
          onOpenDiff={onOpenDiff}
        />
      ))}
    </View>
  );
});
