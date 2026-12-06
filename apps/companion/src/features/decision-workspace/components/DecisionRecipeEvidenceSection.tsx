import React from 'react';
import { Image, Pressable, Text, View } from 'react-native';

import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import {
  type ArtifactManifestEntry,
  artifactSource,
  artifactUrlForEntry,
  classifyArtifact,
  CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
  type VisualArtifactPair,
} from '../../../lib/artifact-url';
import { diffArtifactCandidate } from '../../../lib/diff';
import { baseStyles } from '../../../lib/theme';
import { artifactFilterParamForWorkspaceNav } from '../../../lib/workspace-navigation';
import { decisionWorkspaceStyles as styles } from '../styles/decision-workspace.styles';

export interface DecisionRecipeEvidenceSectionProps {
  runId: string;
  recipeArtifactCount: number | null;
  recipeAvailable?: boolean;
  previewArtifacts: ArtifactManifestEntry[];
  primaryPair: VisualArtifactPair | null;
  authHeaders: Record<string, string>;
  gatewayUrl: string;
  onOpenRecipeArtifacts: () => void;
  onOpenRecipeArtifact: (
    artifactPath: string,
    recipeRunId: string,
    filter?: ReturnType<typeof artifactFilterParamForWorkspaceNav>,
  ) => void;
}

export const DecisionRecipeEvidenceSection = React.memo(function DecisionRecipeEvidenceSection({
  runId,
  recipeArtifactCount,
  recipeAvailable,
  previewArtifacts,
  primaryPair,
  authHeaders,
  gatewayUrl,
  onOpenRecipeArtifacts,
  onOpenRecipeArtifact,
}: DecisionRecipeEvidenceSectionProps) {
  const recipeCountLabel =
    recipeArtifactCount === null ? 'loading' : recipeAvailable ? String(recipeArtifactCount) : '-';

  return (
    <View style={styles.section}>
      <View style={styles.recipeEvidenceHeader}>
        <View style={styles.recipeEvidenceTitleBlock}>
          <Text style={styles.sectionTitle}>Recipe evidence</Text>
          <Text style={styles.recipeEvidenceMeta}>
            {recipeCountLabel} recipe artifact{recipeArtifactCount === 1 ? '' : 's'} available from
            this gate.
          </Text>
        </View>
        <Pressable style={styles.recipeEvidenceOpenButton} onPress={onOpenRecipeArtifacts}>
          <Text style={styles.recipeEvidenceOpenText}>Recipe files</Text>
        </Pressable>
      </View>
      {primaryPair ? (
        <View style={styles.recipePairPreview}>
          <BeforeAfterPreview
            pair={primaryPair}
            authHeaders={authHeaders}
            onOpenArtifact={(artifactPath) => {
              const target = [primaryPair.before, primaryPair.after].find(
                (artifact) => artifact.path === artifactPath,
              );
              onOpenRecipeArtifact(
                artifactPath,
                target?.recipeRunId ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM,
                artifactFilterParamForWorkspaceNav('compare'),
              );
            }}
            eyebrow="Recipe evidence"
            title="Recipe before → after"
            hint="Tap side"
            imageHeight={72}
          />
        </View>
      ) : null}
      {previewArtifacts.length > 0 ? (
        <View style={styles.recipePreviewStrip}>
          {previewArtifacts.map((artifact) => {
            const mediaType = classifyArtifact(artifact);
            const recipeRunId = artifact.recipeRunId ?? CURRENT_ARTIFACTS_RECIPE_RUN_PARAM;
            const isDiffArtifact = diffArtifactCandidate([artifact])?.path === artifact.path;
            return (
              <Pressable
                key={`${recipeRunId}:${artifact.path}`}
                style={styles.recipePreviewTile}
                onPress={() =>
                  onOpenRecipeArtifact(
                    artifact.path,
                    recipeRunId,
                    isDiffArtifact
                      ? artifactFilterParamForWorkspaceNav('compare')
                      : artifactFilterParamForWorkspaceNav('recipe'),
                  )
                }
              >
                {mediaType === 'image' ? (
                  <Image
                    source={artifactSource(
                      artifactUrlForEntry(gatewayUrl, runId, artifact),
                      authHeaders,
                    )}
                    style={styles.recipePreviewImage}
                    resizeMode="cover"
                  />
                ) : (
                  <View style={styles.recipePreviewDocument}>
                    <Text style={styles.recipePreviewKind}>
                      {isDiffArtifact ? 'DIFF' : mediaType.toUpperCase()}
                    </Text>
                  </View>
                )}
                <Text style={styles.recipePreviewPath} numberOfLines={1}>
                  {artifact.path.split('/').pop() ?? artifact.path}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : (
        <Text style={baseStyles.textMuted}>
          Recipe runs are present, but no previewable recipe artifacts were found.
        </Text>
      )}
    </View>
  );
});
