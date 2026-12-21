import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  evidenceClipIndex,
  evidenceInlineClipForRow,
  type EvidenceReviewComparisonMedia,
  type EvidenceReviewComparisonViewRow,
  type EvidenceReviewModel,
} from '@farmslot/adapter-sdk/evidence';

import type { ArtifactHttpHeaders, ArtifactManifestEntry } from '../lib/artifact-url';
import { colors, fonts, spacing } from '../lib/theme';
import type { UniversalImageTarget } from '../lib/universal-visual-feedback';

import { CompareMedia } from './CompareMedia';
import { type InlineClipEvent, inlineClipKey, inlineMediaKey } from './evidence-inline-clip-model';
import { EvidenceInlineClipPreview } from './EvidenceInlineClipPreview';

/** A comparison capture in the manifest-entry shape the Companion media renderers read. */
export function comparisonArtifact(media: EvidenceReviewComparisonMedia, url: string) {
  return {
    ...media,
    type: media.mediaType,
    purpose: media.capture?.role ?? 'evidence',
    url,
    path: media.artifactPath,
  };
}

interface EvidenceComparisonSlotsProps {
  row: EvidenceReviewComparisonViewRow;
  evidenceModel: EvidenceReviewModel;
  runId: string;
  authHeaders?: ArtifactHttpHeaders;
  artifactMetaByPath: ReadonlyMap<string, ArtifactManifestEntry>;
  artifactUrl(path: string): string;
  open(path: string): void;
  onAnnotateVisual?: (target: UniversalImageTarget) => void;
  /** The workspace's single inline decoder owner. */
  activeInlineKey: string | null;
  onInlineClip(event: InlineClipEvent): void;
}

/**
 * An AC card without a full Before/After pair. A clip-backed AC with neither capture previews its
 * recorded sub-clip inline instead of two empty slots; otherwise each role keeps its own slot.
 */
export function EvidenceComparisonSlots({
  row,
  evidenceModel,
  runId,
  authHeaders,
  artifactMetaByPath,
  artifactUrl,
  open,
  onAnnotateVisual,
  activeInlineKey,
  onInlineClip,
}: EvidenceComparisonSlotsProps) {
  const claimId = row.claim.id;
  const inlineClip = evidenceInlineClipForRow(row);
  if (inlineClip) {
    const key = inlineClipKey(claimId);
    const videoPath = evidenceModel.artifactPath(inlineClip.videoPath);
    return (
      <EvidenceInlineClipPreview
        claimId={claimId}
        clip={inlineClip}
        uri={artifactUrl(videoPath)}
        sha256={artifactMetaByPath.get(videoPath)?.sha256}
        authHeaders={authHeaders}
        active={activeInlineKey === key}
        onActivate={() => onInlineClip({ type: 'activate', key })}
        onOpenFullscreen={() => {
          onInlineClip({ type: 'clear' });
          const selection = evidenceModel.selectClaim(claimId);
          const index = evidenceClipIndex(selection?.clips ?? [], inlineClip);
          if (index >= 0) evidenceModel.cueClip(index);
          open(videoPath);
        }}
      />
    );
  }
  return (
    <View style={styles.row}>
      {(['before', 'after'] as const).map((role) => {
        const media = role === 'before' ? row.selectedBefore : row.selectedAfter;
        const converted = media ? comparisonArtifact(media, artifactUrl(media.artifactPath)) : null;
        const label = role === 'before' ? 'Before' : 'After';
        const testId = `companion-evidence-comparison-${claimId}-${role}`;
        const key = inlineMediaKey(claimId, role);
        return (
          <View key={role} style={styles.slot}>
            <Text style={styles.title}>{label}</Text>
            {media && converted ? (
              <>
                <Pressable
                  onPress={() => {
                    evidenceModel.selectComparisonMedia(media.identity);
                    open(media.artifactPath);
                  }}
                  testID={testId}
                  accessibilityRole="button"
                  accessibilityLabel={`Open ${role} artifact ${media.artifactPath}`}
                >
                  <CompareMedia
                    artifact={converted}
                    testIdPrefix={testId}
                    authHeaders={authHeaders}
                    height={180}
                    active={activeInlineKey === key}
                    onActivate={() => onInlineClip({ type: 'activate', key })}
                  />
                </Pressable>
                {onAnnotateVisual && media.mediaType === 'image' ? (
                  <Pressable
                    testID={`companion-evidence-annotate-${claimId}-${role}`}
                    accessibilityRole="button"
                    style={styles.action}
                    onPress={() =>
                      onAnnotateVisual({
                        uri: converted.url,
                        label: `${claimId} · ${label}`,
                        artifactPath: media.artifactPath,
                        runId,
                        recipeRunId:
                          media.recipeRunId ??
                          artifactMetaByPath.get(media.artifactPath)?.recipeRunId,
                        bundleDigest: artifactMetaByPath.get(media.artifactPath)?.bundleDigest,
                        headers: authHeaders,
                        sha256: artifactMetaByPath.get(media.artifactPath)?.sha256,
                      })
                    }
                  >
                    <Text style={styles.actionText}>Annotate</Text>
                  </Pressable>
                ) : null}
              </>
            ) : (
              <Text style={styles.subtitle}>No qualified {role} capture</Text>
            )}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    marginTop: spacing.sm,
  },
  slot: { flex: 1, gap: spacing.xs },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '800',
  },
  subtitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    marginTop: spacing.xs,
  },
  action: {
    backgroundColor: colors.accent + '18',
    borderColor: colors.accent + '55',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  actionText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
});
