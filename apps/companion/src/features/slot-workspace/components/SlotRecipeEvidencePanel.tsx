import { Pressable, ScrollView, Text, View } from 'react-native';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import {
  type ArtifactHttpHeaders,
  type ArtifactManifestEntry,
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
  type VisualArtifactPair,
} from '../../../lib/artifact-url';
import type { SlotRecipeEvidenceSummary } from '../../../lib/slot-workspace';
import { colors } from '../../../lib/theme';
import { artifactFilterParamForWorkspaceNav } from '../../../lib/workspace-navigation';
import { slotWorkspaceStyles as styles } from '../styles/slot-workspace.styles';

import { ArtifactPreviewTile, recipeStatusColor } from './SlotWorkspacePrimitives';

export interface SlotRecipeEvidencePanelProps {
  summary: SlotRecipeEvidenceSummary;
  selectedRecipeRunId: string | null;
  selectedArtifactCount: number;
  runId: string;
  gatewayUrl: string;
  artifactAuthHeaders: ArtifactHttpHeaders;
  previewArtifacts: ArtifactManifestEntry[];
  primaryPair: VisualArtifactPair | null;
  onOpenRecipeArtifacts: (
    recipeRunId: string,
    artifactPath?: string,
    filter?: ReturnType<typeof artifactFilterParamForWorkspaceNav>,
  ) => void;
  onSelectRecipeRun: (recipeRunId: string | null) => void;
}

function RecipeRunPickerRail({
  summary,
  selectedRecipeRunId,
  onSelectRecipeRun,
}: {
  summary: SlotRecipeEvidenceSummary;
  selectedRecipeRunId: string | null;
  onSelectRecipeRun: (recipeRunId: string | null) => void;
}) {
  return (
    <ScrollView horizontal showsHorizontalScrollIndicator={false}>
      <Pressable
        style={[styles.recipeRunChip, !selectedRecipeRunId && styles.recipeRunChipActive]}
        onPress={() => onSelectRecipeRun(null)}
      >
        <View style={styles.recipeRunChipHeader}>
          <Text style={[styles.recipeRunStatus, { color: colors.accent }]}>current</Text>
          <Text style={styles.recipeRunPromoted}>default</Text>
        </View>
        <Text
          style={[
            styles.recipeRunChipTitle,
            !selectedRecipeRunId && styles.recipeRunChipTitleActive,
          ]}
          numberOfLines={1}
        >
          Current preview
        </Text>
        <Text style={styles.recipeRunChipMeta}>
          gateway selected · {summary.totalArtifacts} artifact
          {summary.totalArtifacts === 1 ? '' : 's'}
        </Text>
      </Pressable>
      {summary.groups.map((group) => {
        const active = group.id === selectedRecipeRunId;
        const statusColor = recipeStatusColor(group.status);
        return (
          <Pressable
            key={group.id}
            style={[styles.recipeRunChip, active && styles.recipeRunChipActive]}
            onPress={() => onSelectRecipeRun(group.id)}
          >
            <View style={styles.recipeRunChipHeader}>
              <Text style={[styles.recipeRunStatus, { color: statusColor }]}>{group.status}</Text>
              {group.promoted ? <Text style={styles.recipeRunPromoted}>promoted</Text> : null}
            </View>
            <Text
              style={[styles.recipeRunChipTitle, active && styles.recipeRunChipTitleActive]}
              numberOfLines={1}
            >
              {group.label}
            </Text>
            <Text style={styles.recipeRunChipMeta}>
              {group.artifactCount} artifact
              {group.artifactCount === 1 ? '' : 's'}
              {group.isStale ? ' · stale' : ''}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

export function SlotRecipeEvidencePanel({
  summary,
  selectedRecipeRunId,
  selectedArtifactCount,
  runId,
  gatewayUrl,
  artifactAuthHeaders,
  previewArtifacts,
  primaryPair,
  onOpenRecipeArtifacts,
  onSelectRecipeRun,
}: SlotRecipeEvidencePanelProps) {
  return (
    <View style={styles.recipeEvidencePanel}>
      <View style={styles.workspaceGateHeader}>
        <View>
          <Text style={styles.recipeEvidenceTitle}>Recipe evidence</Text>
          <Text style={styles.recipeEvidenceMeta}>
            {summary.totalRuns} run{summary.totalRuns === 1 ? '' : 's'} · {summary.totalArtifacts}{' '}
            artifact
            {summary.totalArtifacts === 1 ? '' : 's'} · {summary.passingRuns} pass ·{' '}
            {summary.failingRuns} fail
            {summary.staleRuns > 0 ? ` · ${summary.staleRuns} stale` : ''}
          </Text>
        </View>
        <View style={styles.recipeEvidenceHeaderActions}>
          {selectedRecipeRunId ? (
            <Text style={styles.recipeEvidenceSelected}>{selectedArtifactCount} selected</Text>
          ) : null}
          <Pressable
            style={styles.recipeEvidenceOpenButton}
            onPress={() =>
              onOpenRecipeArtifacts(selectedRecipeRunId ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM)
            }
          >
            <Text style={styles.recipeEvidenceOpenText}>Recipe files</Text>
          </Pressable>
        </View>
      </View>
      {primaryPair ? (
        <BeforeAfterPreview
          pair={primaryPair}
          authHeaders={artifactAuthHeaders}
          onOpenArtifact={(artifactPath) => {
            const target = [primaryPair.before, primaryPair.after].find(
              (artifact) => artifact.path === artifactPath,
            );
            onOpenRecipeArtifacts(
              target?.recipeRunId ?? selectedRecipeRunId ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
              artifactPath,
              artifactFilterParamForWorkspaceNav('compare'),
            );
          }}
          title="Recipe before → after"
          hint="Tap to inspect"
          imageHeight={70}
        />
      ) : null}
      {previewArtifacts.length > 0 ? (
        <View style={styles.recipePreviewStrip}>
          {previewArtifacts.map((artifact) => {
            const recipeRunId =
              artifact.recipeRunId ?? selectedRecipeRunId ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM;
            return (
              <ArtifactPreviewTile
                key={`${recipeRunId}:${artifact.path}`}
                artifact={artifact}
                runId={runId}
                gatewayUrl={gatewayUrl}
                artifactAuthHeaders={artifactAuthHeaders}
                onPress={() => onOpenRecipeArtifacts(recipeRunId, artifact.path)}
              />
            );
          })}
        </View>
      ) : null}
      <View style={styles.recipeRunPickerHeader}>
        <Text style={styles.recipeRunPickerTitle}>Preview recipe run</Text>
        <Text style={styles.recipeRunPickerHint} numberOfLines={1}>
          Tap to update this slot preview · Open for full artifacts
        </Text>
      </View>
      <RecipeRunPickerRail
        summary={summary}
        selectedRecipeRunId={selectedRecipeRunId}
        onSelectRecipeRun={onSelectRecipeRun}
      />
    </View>
  );
}
