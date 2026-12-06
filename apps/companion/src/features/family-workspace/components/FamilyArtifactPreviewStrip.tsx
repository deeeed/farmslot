import React from 'react';
import { Image, Pressable, Text, View } from 'react-native';

import { type FamilyObservabilityArtifact } from '@farmslot/protocol';

import { type ArtifactManifestEntry, classifyArtifact } from '../../../lib/artifact-url';
import { diffArtifactCandidate } from '../../../lib/diff';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

export interface PreviewStripItem {
  key: string;
  url: string;
  path: string;
  artifact: FamilyObservabilityArtifact;
  classifyTarget?: ArtifactManifestEntry;
}

const ArtifactPreviewTile = React.memo(function ArtifactPreviewTile({
  item,
  artifactAuthHeaders,
  onOpenVisual,
  onOpenDocument,
  onOpenDiffArtifact,
  onOpenArtifact,
}: {
  item: PreviewStripItem;
  artifactAuthHeaders: Record<string, string>;
  onOpenVisual: (uri: string) => void;
  onOpenDocument: (artifact: FamilyObservabilityArtifact) => void;
  onOpenDiffArtifact: (artifact: FamilyObservabilityArtifact) => void;
  onOpenArtifact: (artifactPath: string) => void;
}) {
  const sourceEntry = item.classifyTarget ?? item.artifact;
  const mediaType = classifyArtifact(sourceEntry);
  const isDiffArtifact = diffArtifactCandidate([sourceEntry])?.path === item.path;
  const handlePress = () => {
    if (mediaType === 'image' || mediaType === 'video') {
      onOpenVisual(item.url);
    } else if (isDiffArtifact) {
      onOpenDiffArtifact(item.artifact);
    } else if (mediaType === 'document') {
      onOpenDocument(item.artifact);
    } else {
      onOpenArtifact(item.path);
    }
  };

  return (
    <Pressable style={styles.focusEvidenceItem} onPress={handlePress}>
      {mediaType === 'image' ? (
        <Image
          source={{ uri: item.url, headers: artifactAuthHeaders }}
          style={styles.focusEvidenceImage}
        />
      ) : (
        <View style={styles.focusEvidenceDoc}>
          <Text style={styles.focusEvidenceDocType}>
            {isDiffArtifact ? 'DIFF' : mediaType.toUpperCase()}
          </Text>
        </View>
      )}
      <Text style={styles.focusEvidencePath} numberOfLines={1}>
        {item.path.split('/').pop() ?? item.path}
      </Text>
    </Pressable>
  );
});

export const FamilyArtifactPreviewStrip = React.memo(function FamilyArtifactPreviewStrip({
  items,
  artifactAuthHeaders,
  onOpenVisual,
  onOpenDocument,
  onOpenDiffArtifact,
  onOpenArtifact,
}: {
  items: PreviewStripItem[];
  artifactAuthHeaders: Record<string, string>;
  onOpenVisual: (uri: string) => void;
  onOpenDocument: (artifact: FamilyObservabilityArtifact) => void;
  onOpenDiffArtifact: (artifact: FamilyObservabilityArtifact) => void;
  onOpenArtifact: (artifactPath: string) => void;
}) {
  return (
    <View style={styles.focusEvidenceStrip}>
      {items.map((item) => (
        <ArtifactPreviewTile
          key={item.key}
          item={item}
          artifactAuthHeaders={artifactAuthHeaders}
          onOpenVisual={onOpenVisual}
          onOpenDocument={onOpenDocument}
          onOpenDiffArtifact={onOpenDiffArtifact}
          onOpenArtifact={onOpenArtifact}
        />
      ))}
    </View>
  );
});
