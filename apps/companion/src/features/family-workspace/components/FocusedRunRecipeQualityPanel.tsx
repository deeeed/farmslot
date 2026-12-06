import React from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  type FamilyObservabilityRunSummary,
  type RecipeRunArtifactGroup,
} from '@farmslot/protocol';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import {
  artifactsForRecipeRun,
  artifactUrlForEntry,
  groupVisualArtifactPairs,
} from '../../../lib/artifact-url';
import { artifactFilterParamForWorkspaceNav } from '../../../lib/workspace-navigation';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import { recipeQualityColor } from './family-workspace-helpers';

export interface FocusedRunRecipeQualityPanelProps {
  run: FamilyObservabilityRunSummary;
  gatewayUrl: string;
  artifactAuthHeaders: Record<string, string>;
  recipeRuns: RecipeRunArtifactGroup[];
  onOpenRecipe: () => void;
  onOpenRecipeArtifact: (
    recipeRunId: string,
    artifactPath: string,
    filter?: ReturnType<typeof artifactFilterParamForWorkspaceNav>,
  ) => void;
  onOpenArtifacts: () => void;
}

export const FocusedRunRecipeQualityPanel = React.memo(function FocusedRunRecipeQualityPanel({
  run,
  gatewayUrl,
  artifactAuthHeaders,
  recipeRuns,
  onOpenRecipe,
  onOpenRecipeArtifact,
  onOpenArtifacts,
}: FocusedRunRecipeQualityPanelProps) {
  const artifact = run.recipeQualityArtifact;
  const quality = run.recipeQuality;
  const previewRecipeRun = recipeRuns.find((group) => group.promoted) ?? recipeRuns[0] ?? null;
  const previewArtifacts = previewRecipeRun ? artifactsForRecipeRun(previewRecipeRun) : [];
  const visualPairSummary = groupVisualArtifactPairs(previewArtifacts, (entry) =>
    artifactUrlForEntry(gatewayUrl, run.runId, entry),
  );
  const primaryVisualPair = visualPairSummary.pairs[0] ?? null;
  if (!artifact && quality.semantic === 'unknown' && !primaryVisualPair) return null;

  const tone = recipeQualityColor(artifact?.verdict ?? quality.semantic);
  const reasons = artifact?.compact.reasons ?? [quality.reasoning].filter(Boolean);
  const guidance = artifact?.compact.better_version_guidance ?? [];
  const findings = [
    ...(artifact?.structural_findings ?? []),
    ...(artifact?.contextual_findings ?? []),
  ];

  return (
    <View style={[styles.recipeQualityBox, { borderColor: `${tone}66` }]}>
      <View style={styles.focusRetroHeader}>
        <View>
          <Text style={[styles.recipeQualityLabel, { color: tone }]}>Recipe quality</Text>
          <Text style={styles.focusRetroMeta}>
            {artifact?.compact.verdict ?? quality.semantic.toUpperCase()}
            {quality.score != null ? ` · ${quality.score}` : ''} · {quality.source}
          </Text>
        </View>
        <View style={styles.retroActionRow}>
          <Pressable style={styles.retroActionButton} onPress={onOpenRecipe}>
            <Text style={styles.retroActionText}>Recipe files</Text>
          </Pressable>
          <Pressable style={styles.retroActionButton} onPress={onOpenArtifacts}>
            <Text style={styles.retroActionText}>Evidence files</Text>
          </Pressable>
        </View>
      </View>
      {reasons.length > 0 ? (
        <View style={styles.recipeQualityList}>
          {reasons.slice(0, 3).map((reason) => (
            <Text key={reason} style={styles.recipeQualityText} numberOfLines={2}>
              • {reason}
            </Text>
          ))}
        </View>
      ) : null}
      {primaryVisualPair ? (
        <BeforeAfterPreview
          pair={primaryVisualPair}
          authHeaders={artifactAuthHeaders}
          onOpenArtifact={(artifactPath) => {
            const target = [primaryVisualPair.before, primaryVisualPair.after].find(
              (entry) => entry.path === artifactPath,
            );
            onOpenRecipeArtifact(
              target?.recipeRunId ?? previewRecipeRun?.id ?? '',
              artifactPath,
              artifactFilterParamForWorkspaceNav('compare'),
            );
          }}
          title="Recipe before → after"
          hint="Tap to inspect"
          imageHeight={72}
        />
      ) : null}
      {guidance.length > 0 ? (
        <View style={styles.recipeQualityGuidance}>
          <Text style={styles.recipeQualityGuidanceTitle}>Better next recipe</Text>
          {guidance.slice(0, 2).map((item) => (
            <Text key={item} style={styles.recipeQualityText} numberOfLines={2}>
              • {item}
            </Text>
          ))}
        </View>
      ) : null}
      {findings.length > 0 ? (
        <Text style={styles.recipeQualityFindings} numberOfLines={1}>
          Findings:{' '}
          {findings
            .slice(0, 3)
            .map((finding) => finding.code)
            .join(' · ')}
        </Text>
      ) : null}
      {artifact?.meta.fallback_used ? (
        <Text style={styles.recipeQualityFindings} numberOfLines={1}>
          Fallback source: {artifact.meta.fallback_source ?? artifact.meta.producer}
        </Text>
      ) : null}
    </View>
  );
});
