import React from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  type FamilyObservabilityArtifact,
  type FamilyObservabilityRunSummary,
  type RetrospectivePayload,
  type RunDecision,
} from '@farmslot/protocol';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import { type DecisionPresentation } from '../../../lib/decision-presentation';
import { baseStyles, colors } from '../../../lib/theme';
import { workspaceSignalTargetForDecisionLabel } from '../../../lib/workspace-navigation';
import { type FamilyRecipeEvidenceSummary } from '../family-workspace-model';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import {
  formatRecipeCountFallbackValue,
  formatRunDiffValue,
  resolveRetroEvidenceState,
} from './family-workspace-helpers';
import { RetroActionBar, RetroEvidencePreview } from './RetroEvidencePreview';

const RetroHighlightChip = React.memo(function RetroHighlightChip({
  label,
  value,
  onOpenDiff,
  onOpenCompare,
  onOpenEvidence,
}: {
  label: string;
  value: string;
  onOpenDiff: () => void;
  onOpenCompare: () => void;
  onOpenEvidence: () => void;
}) {
  const target = workspaceSignalTargetForDecisionLabel(label);
  const content = (
    <>
      <Text style={styles.retroSignalLabel}>{label}</Text>
      <Text style={styles.retroSignalValue} numberOfLines={1}>
        {value}
        {target ? ' ›' : ''}
      </Text>
    </>
  );
  if (!target) {
    return <View style={styles.retroSignalChip}>{content}</View>;
  }
  const onPress =
    target === 'diff' ? onOpenDiff : target === 'compare' ? onOpenCompare : onOpenEvidence;
  return (
    <Pressable style={[styles.retroSignalChip, styles.retroSignalChipPressable]} onPress={onPress}>
      {content}
    </Pressable>
  );
});

const RetrospectiveMetaSummary = React.memo(function RetrospectiveMetaSummary({
  payload,
  presentation,
  primaryArtifactPath,
}: {
  payload: RetrospectivePayload | null;
  presentation: DecisionPresentation;
  primaryArtifactPath: string | null;
}) {
  return (
    <>
      <View style={styles.retroMetaRow}>
        <Text style={styles.retroMeta}>Outcome: {payload?.outcome ?? 'unknown'}</Text>
        {payload?.ciWatch ? (
          <Text style={styles.retroMeta}>
            CI: {payload.ciWatch.result ?? 'unknown'} · {payload.ciWatch.passed ?? 0}/
            {payload.ciWatch.total ?? 0}
          </Text>
        ) : null}
      </View>
      {presentation.textSections.length > 0 ? (
        <Text style={styles.retroMeta} numberOfLines={1}>
          Reports: {presentation.textSections.map((section) => section.title).join(' · ')}
        </Text>
      ) : null}
      {primaryArtifactPath ? (
        <Text style={styles.retroEvidencePath} numberOfLines={1}>
          Evidence: {primaryArtifactPath}
          {presentation.artifactManifest.length > 1
            ? ` +${presentation.artifactManifest.length - 1}`
            : ''}
        </Text>
      ) : null}
    </>
  );
});

export interface RetrospectiveCardProps {
  run: FamilyObservabilityRunSummary;
  decision: RunDecision;
  recipeEvidence: FamilyRecipeEvidenceSummary | null;
  recipeArtifactCount: number | null;
  recipeAvailable?: boolean;
  gatewayUrl: string;
  artifactAuthHeaders: Record<string, string>;
  onOpenVisual: (uri: string) => void;
  onOpenDocument: (artifact: FamilyObservabilityArtifact) => void;
  onOpenDiffArtifact: (artifact: FamilyObservabilityArtifact) => void;
  onOpenDecision: () => void;
  onOpenRun: () => void;
  onOpenArtifacts: () => void;
  onOpenArtifact: (artifactPath: string) => void;
  onOpenRecipe: () => void;
  onOpenRecipeCompare: (artifactPath?: string) => void;
  onOpenDiff: () => void;
  onOpenTerminal: () => void;
  onOpenSlot: () => void;
  onOpenPR: () => void;
}

export const RetrospectiveCard = React.memo(function RetrospectiveCard(
  props: RetrospectiveCardProps,
) {
  const { run, decision, recipeEvidence, gatewayUrl, artifactAuthHeaders } = props;
  const recipePairCount = recipeEvidence?.pairCount ?? 0;
  const retro = resolveRetroEvidenceState(run, decision, gatewayUrl, recipePairCount);
  const { primaryArtifactPath, primaryVisualPair } = retro;
  const openEvidence = primaryArtifactPath
    ? () => props.onOpenArtifact(primaryArtifactPath)
    : props.onOpenArtifacts;
  const statusTone = decision.resolvedAt ? colors.statusOk : colors.statusWarn;
  const recipePrimaryVisualPair =
    retro.visualPairCount === 0 ? (recipeEvidence?.primaryPair ?? null) : null;
  const openRetroCompare = primaryVisualPair
    ? () => props.onOpenArtifact(primaryVisualPair.after.path)
    : recipePairCount > 0
      ? () => props.onOpenRecipeCompare()
      : props.onOpenArtifacts;

  return (
    <Pressable
      style={[
        styles.retroCard,
        { backgroundColor: `${statusTone}14`, borderColor: `${statusTone}55` },
      ]}
      onPress={props.onOpenDecision}
    >
      <View style={styles.retroHeaderRow}>
        <Text style={[styles.retroRun, { color: statusTone }]}>{run.ticketOrPr}</Text>
        <View style={[styles.retroStatusBadge, { backgroundColor: `${statusTone}22` }]}>
          <Text style={[styles.retroStatusText, { color: statusTone }]}>
            {decision.resolvedAt ? 'Recorded' : 'Pending'}
          </Text>
        </View>
      </View>
      <Text style={styles.retroTitle}>{decision.title}</Text>
      <Text style={baseStyles.textSecondary} numberOfLines={3}>
        {retro.presentation.summary || retro.payload?.whatThisIs || decision.description}
      </Text>
      <View style={styles.retroSignalRow}>
        {retro.presentation.highlights.slice(0, 4).map((highlight) => (
          <RetroHighlightChip
            key={`${highlight.label}-${highlight.value}`}
            label={highlight.label}
            value={highlight.value}
            onOpenDiff={props.onOpenDiff}
            onOpenCompare={openRetroCompare}
            onOpenEvidence={openEvidence}
          />
        ))}
      </View>
      <RetrospectiveMetaSummary
        payload={retro.payload}
        presentation={retro.presentation}
        primaryArtifactPath={retro.primaryArtifactPath}
      />
      {retro.artifacts.length > 0 ? (
        <RetroEvidencePreview
          run={run}
          artifacts={retro.artifacts}
          gatewayUrl={gatewayUrl}
          artifactAuthHeaders={artifactAuthHeaders}
          onOpenVisual={props.onOpenVisual}
          onOpenDocument={props.onOpenDocument}
          onOpenDiffArtifact={props.onOpenDiffArtifact}
          onOpenArtifact={props.onOpenArtifact}
          onOpenArtifacts={props.onOpenArtifacts}
        />
      ) : null}
      {recipePrimaryVisualPair ? (
        <View style={styles.retroEvidencePreview}>
          <BeforeAfterPreview
            pair={recipePrimaryVisualPair}
            authHeaders={artifactAuthHeaders}
            onOpenArtifact={props.onOpenRecipeCompare}
            eyebrow="Recipe evidence"
            title="Recipe before → after"
            hint="Retro fallback"
            imageHeight={74}
          />
        </View>
      ) : null}
      <RetroActionBar
        run={run}
        resolved={Boolean(decision.resolvedAt)}
        artifactCount={retro.artifacts.length}
        comparePairCount={retro.comparePairCount}
        recipeValue={formatRecipeCountFallbackValue(
          props.recipeArtifactCount,
          props.recipeAvailable,
        )}
        recipeAvailable={props.recipeAvailable}
        diffValue={formatRunDiffValue(run, 'files')}
        onOpenDecision={props.onOpenDecision}
        onOpenRun={props.onOpenRun}
        onOpenEvidence={openEvidence}
        onOpenCompare={openRetroCompare}
        onOpenRecipe={props.onOpenRecipe}
        onOpenDiff={props.onOpenDiff}
        onOpenPR={props.onOpenPR}
        onOpenSlot={props.onOpenSlot}
        onOpenTerminal={props.onOpenTerminal}
      />
    </Pressable>
  );
});
