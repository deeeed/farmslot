import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import type { EvidenceReviewComparisonMedia } from '@farmslot/adapter-sdk/evidence';

import type { ArtifactHttpHeaders } from '../lib/artifact-url';
import { colors, fonts, spacing } from '../lib/theme';

import { CompareMedia } from './CompareMedia';
import { comparisonArtifact } from './EvidenceComparisonSlots';

/** Thumbnails shown before the rest is left to the Unassigned filter. */
const FALLBACK_THUMBNAILS = 6;

/** Retained media no criterion owns, in view while no criterion has a capture of its own. */
export function EvidenceFallbackStrip({
  media,
  authHeaders,
  artifactUrl,
  onOpen,
  onShowAll,
}: {
  media: readonly EvidenceReviewComparisonMedia[];
  authHeaders?: ArtifactHttpHeaders;
  artifactUrl(path: string): string;
  onOpen(media: EvidenceReviewComparisonMedia): void;
  onShowAll(): void;
}) {
  if (media.length === 0) return null;
  const hidden = media.length - FALLBACK_THUMBNAILS;
  return (
    <View testID="companion-evidence-fallback-media">
      <Text style={styles.label}>Captured media, not linked to a criterion</Text>
      <View style={styles.strip}>
        {media.slice(0, FALLBACK_THUMBNAILS).map((entry) => (
          <Pressable
            key={entry.identity}
            testID={`companion-fallback-media-${entry.artifactPath}`}
            accessibilityRole="button"
            accessibilityLabel={`Open ${entry.name}`}
            onPress={() => onOpen(entry)}
            style={styles.thumbnail}
          >
            <CompareMedia
              artifact={comparisonArtifact(entry, artifactUrl(entry.artifactPath))}
              authHeaders={authHeaders}
              height={72}
              active={false}
            />
          </Pressable>
        ))}
        {hidden > 0 ? (
          <Pressable
            testID="companion-fallback-more"
            accessibilityRole="button"
            onPress={onShowAll}
            style={styles.more}
          >
            <Text style={styles.moreText}>+{hidden} more</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  label: { color: colors.textMuted, fontSize: fonts.sizeXs },
  strip: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, marginTop: spacing.sm },
  thumbnail: { width: 96 },
  more: { justifyContent: 'center', minHeight: 44, paddingHorizontal: spacing.sm },
  moreText: { color: colors.accent, fontSize: fonts.sizeXs, fontWeight: '900' },
});
