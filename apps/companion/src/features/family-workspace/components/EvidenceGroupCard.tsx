import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { type FamilyObservabilityArtifact } from '@farmslot/protocol';

import { ArtifactCard } from '../../../components/ArtifactCard';
import { BeforeAfterPreview } from '../../../components/BeforeAfterPreview';
import { classifyArtifact, groupVisualArtifactPairs } from '../../../lib/artifact-url';
import { diffArtifactCandidate } from '../../../lib/diff';
import {
  familyArtifactKind,
  type FamilyEvidenceGroup,
  familyEvidenceKindLabel,
  familyRunBadgeLabel,
  MAX_ARTIFACTS_PER_FAMILY_EVIDENCE_GROUP,
} from '../../../lib/family-evidence';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

import {
  artifactKindStyle,
  familyArtifactUrl,
  hasRecipeArtifactEntries,
} from './family-workspace-helpers';
import { ArtifactCell, InlineActionButton } from './FamilyWorkspacePrimitives';

const EvidenceGroupArtifactItem = React.memo(function EvidenceGroupArtifactItem({
  artifact,
  groupRun,
  gatewayUrl,
  artifactAuthHeaders,
  onOpenDocument,
  onOpenDiffArtifact,
  onOpenVisual,
  onOpenArtifacts,
}: {
  artifact: FamilyObservabilityArtifact;
  groupRun: FamilyEvidenceGroup['run'];
  gatewayUrl: string;
  artifactAuthHeaders: Record<string, string>;
  onOpenDocument: (artifact: FamilyObservabilityArtifact) => void;
  onOpenDiffArtifact: (artifact: FamilyObservabilityArtifact) => void;
  onOpenVisual: (uri: string) => void;
  onOpenArtifacts: (runId: string, artifactPath?: string) => void;
}) {
  const url = familyArtifactUrl(gatewayUrl, artifact);
  const mediaType = classifyArtifact(artifact);
  const kind = familyArtifactKind(artifact);
  const isDiffArtifact = diffArtifactCandidate([artifact])?.path === artifact.path;
  const onPressDocument =
    mediaType === 'document'
      ? isDiffArtifact
        ? () => onOpenDiffArtifact(artifact)
        : () => onOpenDocument(artifact)
      : undefined;

  return (
    <ArtifactCell>
      <View style={styles.artifactKindRow}>
        <Text style={[styles.artifactKindText, artifactKindStyle(kind)]}>
          {familyEvidenceKindLabel(kind)}
        </Text>
        {groupRun ? (
          <Text style={styles.artifactRunText}>{familyRunBadgeLabel(groupRun)}</Text>
        ) : null}
      </View>
      <ArtifactCard
        url={url}
        path={artifact.path}
        purpose={artifact.purpose}
        sizeBytes={artifact.sizeBytes}
        sha256={artifact.sha256}
        authHeaders={artifactAuthHeaders}
        onPressImage={mediaType === 'image' ? () => onOpenVisual(url) : undefined}
        onPressVideo={mediaType === 'video' ? () => onOpenVisual(url) : undefined}
        onPressDocument={onPressDocument}
        documentLabel={isDiffArtifact ? 'DIFF' : undefined}
        documentHint={isDiffArtifact ? 'Tap to review diff' : undefined}
      />
      <Pressable
        style={styles.artifactWorkspaceButton}
        onPress={() => onOpenArtifacts(artifact.runId, artifact.path)}
      >
        <Text style={styles.artifactWorkspaceText}>
          {isDiffArtifact ? 'Open diff' : 'Open in artifacts'}
        </Text>
      </Pressable>
    </ArtifactCell>
  );
});

const EvidenceGroupFooterActions = React.memo(function EvidenceGroupFooterActions({
  sourceRun,
  hasRecipes,
  onOpenRun,
  onOpenArtifacts,
  onOpenRecipe,
  onOpenDiff,
  onOpenSlot,
  onOpenTerminal,
}: {
  sourceRun: NonNullable<FamilyEvidenceGroup['run']>;
  hasRecipes: boolean;
  onOpenRun: (runId: string) => void;
  onOpenArtifacts: (runId: string, artifactPath?: string) => void;
  onOpenRecipe: (runId: string) => void;
  onOpenDiff: (run: NonNullable<FamilyEvidenceGroup['run']>) => void;
  onOpenSlot: (slotId: string, runId: string) => void;
  onOpenTerminal: (slotId: string, runId: string) => void;
}) {
  return (
    <View style={styles.evidenceGroupActions}>
      <InlineActionButton label="Run detail" onPress={() => onOpenRun(sourceRun.runId)} />
      <InlineActionButton label="Evidence files" onPress={() => onOpenArtifacts(sourceRun.runId)} />
      {hasRecipes ? (
        <InlineActionButton label="Recipe files" onPress={() => onOpenRecipe(sourceRun.runId)} />
      ) : null}
      {sourceRun.diffStat.available || sourceRun.slotId ? (
        <InlineActionButton label="Diff view" onPress={() => onOpenDiff(sourceRun)} />
      ) : null}
      {sourceRun.slotId ? (
        <>
          <InlineActionButton
            label="Slot"
            onPress={() => onOpenSlot(sourceRun.slotId!, sourceRun.runId)}
          />
          <InlineActionButton
            label="Terminal"
            onPress={() => onOpenTerminal(sourceRun.slotId!, sourceRun.runId)}
          />
        </>
      ) : null}
    </View>
  );
});

export interface EvidenceGroupCardProps {
  group: FamilyEvidenceGroup;
  gatewayUrl: string;
  artifactAuthHeaders: Record<string, string>;
  onOpenDocument: (artifact: FamilyObservabilityArtifact) => void;
  onOpenDiffArtifact: (artifact: FamilyObservabilityArtifact) => void;
  onOpenVisual: (uri: string) => void;
  onOpenRun: (runId: string) => void;
  onOpenArtifacts: (runId: string, artifactPath?: string) => void;
  onOpenRecipe: (runId: string) => void;
  onOpenDiff: (run: NonNullable<FamilyEvidenceGroup['run']>) => void;
  onOpenTerminal: (slotId: string, runId: string) => void;
  onOpenSlot: (slotId: string, runId: string) => void;
}

export const EvidenceGroupCard = React.memo(function EvidenceGroupCard({
  group,
  gatewayUrl,
  artifactAuthHeaders,
  onOpenDocument,
  onOpenDiffArtifact,
  onOpenVisual,
  onOpenRun,
  onOpenArtifacts,
  onOpenRecipe,
  onOpenDiff,
  onOpenTerminal,
  onOpenSlot,
}: EvidenceGroupCardProps) {
  const visibleArtifacts = group.artifacts.slice(0, MAX_ARTIFACTS_PER_FAMILY_EVIDENCE_GROUP);
  const hiddenArtifacts = group.artifacts.length - visibleArtifacts.length;
  const sourceRun = group.run;
  const groupWorkspaceRunId = sourceRun?.runId ?? group.artifacts[0]?.runId ?? null;
  const visualPairs = groupVisualArtifactPairs(group.artifacts, (artifact) =>
    familyArtifactUrl(gatewayUrl, artifact),
  ).pairs;
  const primaryVisualPair = visualPairs[0] ?? null;
  const openGroupPairArtifact = (artifactPath: string) => {
    const artifact = group.artifacts.find((item) => item.path === artifactPath);
    const targetRunId = artifact?.runId ?? groupWorkspaceRunId;
    if (targetRunId) {
      onOpenArtifacts(targetRunId, artifactPath);
    }
  };

  return (
    <View style={[styles.evidenceGroupCard, group.capturedBeforeRun && styles.carriedGroupCard]}>
      <View style={styles.evidenceGroupHeader}>
        <View style={styles.evidenceGroupTitleWrap}>
          <Text style={styles.evidenceGroupTitle}>{group.title}</Text>
          <Text style={styles.evidenceGroupMeta} numberOfLines={2}>
            {group.subtitle}
          </Text>
        </View>
        <View style={styles.evidenceGroupHeaderActions}>
          <Text style={styles.evidenceGroupCount}>{group.artifacts.length}</Text>
          {groupWorkspaceRunId ? (
            <Pressable
              style={styles.evidenceGroupWorkspaceButton}
              onPress={() => onOpenArtifacts(groupWorkspaceRunId)}
            >
              <Text style={styles.evidenceGroupWorkspaceText}>Workspace</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
      {primaryVisualPair ? (
        <BeforeAfterPreview
          pair={primaryVisualPair}
          authHeaders={artifactAuthHeaders}
          onOpenArtifact={openGroupPairArtifact}
          eyebrow="Family evidence"
          title="Evidence before → after"
          hint={`${visualPairs.length} pair${visualPairs.length === 1 ? '' : 's'}`}
          imageHeight={74}
        />
      ) : null}
      <View style={styles.artifactGrid}>
        {visibleArtifacts.map((artifact) => (
          <EvidenceGroupArtifactItem
            key={`${artifact.runId}:${artifact.path}`}
            artifact={artifact}
            groupRun={group.run}
            gatewayUrl={gatewayUrl}
            artifactAuthHeaders={artifactAuthHeaders}
            onOpenDocument={onOpenDocument}
            onOpenDiffArtifact={onOpenDiffArtifact}
            onOpenVisual={onOpenVisual}
            onOpenArtifacts={onOpenArtifacts}
          />
        ))}
      </View>
      {hiddenArtifacts > 0 ? (
        groupWorkspaceRunId ? (
          <Pressable
            style={styles.evidenceGroupMoreButton}
            onPress={() => onOpenArtifacts(groupWorkspaceRunId)}
          >
            <Text style={styles.evidenceGroupMore}>
              +{hiddenArtifacts} more in this batch · open all
            </Text>
          </Pressable>
        ) : (
          <Text style={styles.evidenceGroupMore}>+{hiddenArtifacts} more in this batch</Text>
        )
      ) : null}
      {sourceRun ? (
        <EvidenceGroupFooterActions
          sourceRun={sourceRun}
          hasRecipes={hasRecipeArtifactEntries(group.artifacts)}
          onOpenRun={onOpenRun}
          onOpenArtifacts={onOpenArtifacts}
          onOpenRecipe={onOpenRecipe}
          onOpenDiff={onOpenDiff}
          onOpenSlot={onOpenSlot}
          onOpenTerminal={onOpenTerminal}
        />
      ) : null}
    </View>
  );
});
