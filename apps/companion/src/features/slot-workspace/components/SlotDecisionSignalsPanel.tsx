import { Pressable, Text, View } from 'react-native';

import { extractRunArtifactManifest, type Run, type RunDecision } from '@farmslot/protocol';

import { type DecisionPresentation, presentDecision } from '../../../lib/decision-presentation';
import { workspaceSignalTargetForDecisionLabel } from '../../../lib/workspace-navigation';
import { TONE_COLORS } from '../slot-workspace-model';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

export function decisionPresentationForRun(run: Run, decision: RunDecision): DecisionPresentation {
  return presentDecision({
    ...decision,
    slotId: run.slotId,
    context: {
      ...(decision.context ?? {}),
      runId: run.id,
      familyId: run.familyId,
      ticketOrPr: run.ticketOrPr,
      slotId: run.slotId,
      project: run.project,
      artifactManifest: extractRunArtifactManifest(run),
    },
    runMeta: {
      runId: run.id,
      familyId: run.familyId,
      flowType: run.flowType,
      ticketOrPr: run.ticketOrPr,
      ...(run.prNumber ? { prNumber: run.prNumber } : {}),
      ...(run.branch ? { branch: run.branch } : {}),
      ...(run.metrics?.runner ? { runner: run.metrics.runner } : {}),
      ...(run.metrics?.model ? { model: run.metrics.model } : {}),
      ...(run.summary ? { summary: run.summary } : {}),
    },
  });
}

function SlotDecisionSignalCard({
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
      style={[styles.decisionSignalCard, { borderLeftColor: tone }]}
      onPress={() => onOpenDecision(decision.id)}
    >
      <View style={styles.row}>
        <View style={[styles.decisionSignalBadge, { backgroundColor: `${tone}22` }]}>
          <Text style={[styles.decisionSignalBadgeText, { color: tone }]}>
            {resolved ? 'Resolved' : presentation.kindLabel}
          </Text>
        </View>
        <Text style={styles.pendingDecisionCta}>
          {presentation.kind === 'retrospective' ? 'Retro' : 'Review'}
        </Text>
      </View>
      <Text style={styles.pendingDecisionText} numberOfLines={2}>
        {presentation.title}
      </Text>
      <Text style={styles.decisionSignalSummary} numberOfLines={2}>
        {presentation.summary || presentation.description}
      </Text>
      {presentation.highlights.length > 0 ? (
        <View style={styles.decisionSignalChipRow}>
          {presentation.highlights.slice(0, 3).map((item) => {
            const signalTone = TONE_COLORS[item.tone ?? 'info'];
            const target = workspaceSignalTargetForDecisionLabel(item.label);
            const content = (
              <Text style={[styles.decisionSignalChipText, { color: signalTone }]}>
                {item.label}: {item.value}
                {target ? ' ›' : ''}
              </Text>
            );
            return target ? (
              <Pressable
                key={`${decision.id}:${item.label}:${item.value}`}
                style={[styles.decisionSignalChip, { borderColor: `${signalTone}66` }]}
                onPress={
                  target === 'diff'
                    ? onOpenDiff
                    : target === 'compare'
                      ? onOpenCompare
                      : onOpenArtifacts
                }
              >
                {content}
              </Pressable>
            ) : (
              <View
                key={`${decision.id}:${item.label}:${item.value}`}
                style={[styles.decisionSignalChip, { borderColor: `${signalTone}66` }]}
              >
                {content}
              </View>
            );
          })}
        </View>
      ) : null}
    </Pressable>
  );
}

export function SlotDecisionSignalsPanel({
  run,
  decisions,
  onOpenDecision,
  onOpenArtifacts,
  onOpenCompare,
  onOpenDiff,
}: {
  run: Run;
  decisions: RunDecision[];
  onOpenDecision: (decisionId: string) => void;
  onOpenArtifacts: () => void;
  onOpenCompare: () => void;
  onOpenDiff: () => void;
}) {
  const cards = [...decisions]
    .sort((left, right) => Number(Boolean(left.resolvedAt)) - Number(Boolean(right.resolvedAt)))
    .slice(0, 3)
    .map((decision) => ({
      decision,
      presentation: decisionPresentationForRun(run, decision),
    }));

  return (
    <View style={styles.decisionSignalsPanel}>
      <View style={styles.workspaceGateHeader}>
        <View>
          <Text style={styles.recipeEvidenceTitle}>Review / retro signals</Text>
          <Text style={styles.recipeEvidenceMeta}>
            {decisions.length} decision{decisions.length === 1 ? '' : 's'} ·{' '}
            {decisions.filter((decision) => !decision.resolvedAt).length} pending
          </Text>
        </View>
      </View>
      {cards.map(({ decision, presentation }) => (
        <SlotDecisionSignalCard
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
}
