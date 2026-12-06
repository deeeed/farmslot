import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { viewIntegerField } from '@farmslot/protocol';

import { ComparisonCard } from '../../../components/ArtifactCard';
import { PairNavigation } from '../../../components/EvidenceReviewWorkspace';
import { useViewChoice } from '../../../components/view-state';
import { type ArtifactManifestEntry, type VisualArtifactPair } from '../../../lib/artifact-url';
import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

type FamilyCompareArtifact = ArtifactManifestEntry & { runId?: string } & {
  url: string;
};
type FamilyComparePair = VisualArtifactPair<ArtifactManifestEntry & { runId?: string }>;

export interface FamilyComparePanelProps {
  pairs: FamilyComparePair[];
  recipeFallback: boolean;
  artifactAuthHeaders: Record<string, string>;
  onOpenVisual: (uri: string) => void;
  onOpenArtifactWorkspace: (artifact: FamilyCompareArtifact) => void;
  onOpenArtifacts: () => void;
}

export const FamilyComparePanel = React.memo(function FamilyComparePanel({
  pairs,
  recipeFallback,
  artifactAuthHeaders,
  onOpenVisual,
  onOpenArtifactWorkspace,
  onOpenArtifacts,
}: FamilyComparePanelProps) {
  const [pairIndex, setPairIndex] = useViewChoice(viewIntegerField('familyCompareIndex'));
  if (pairs.length === 0) return null;
  const pair = pairs[Math.min(pairIndex, pairs.length - 1)] ?? pairs[0];
  return (
    <View style={styles.section}>
      <View style={styles.sectionHeader}>
        <View>
          <Text style={styles.sectionTitle}>
            {recipeFallback ? 'Recipe before → after compare' : 'Before → After compare'}
          </Text>
          <Text style={styles.sectionMeta}>
            {pairs.length} visual difference pair{pairs.length === 1 ? '' : 's'}
            {recipeFallback ? ' · recipe fallback' : ''}
          </Text>
        </View>
        <Pressable style={styles.compactOpenButton} onPress={onOpenArtifacts}>
          <Text style={styles.compactOpenText}>
            {recipeFallback ? 'Recipe compare' : 'Evidence files'}
          </Text>
        </Pressable>
      </View>
      {pairs.length > 1 ? (
        <PairNavigation
          index={pairIndex}
          total={pairs.length}
          testIdPrefix="companion-family-before-after-pairs"
          onPrevious={() => setPairIndex((index) => Math.max(0, index - 1))}
          onNext={() => setPairIndex((index) => Math.min(pairs.length - 1, index + 1))}
        />
      ) : null}
      <View>
        <ComparisonCard
          pair={pair}
          authHeaders={artifactAuthHeaders}
          onOpenBefore={() => onOpenVisual(pair.before.url)}
          onOpenAfter={() => onOpenVisual(pair.after.url)}
        />
        <View style={styles.comparePairActions}>
          <Pressable
            style={styles.comparePairAction}
            onPress={() => onOpenArtifactWorkspace(pair.before)}
          >
            <Text style={styles.comparePairActionText}>Before artifacts</Text>
          </Pressable>
          <Pressable
            style={styles.comparePairAction}
            onPress={() => onOpenArtifactWorkspace(pair.after)}
          >
            <Text style={styles.comparePairActionText}>After artifacts</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
});
