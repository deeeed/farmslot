import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  evidenceClipIndex,
  type EvidenceReviewComparisonMedia,
  type EvidenceReviewComparisonViewRow,
  type EvidenceReviewModel,
  type EvidenceRowLayout,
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

export interface EvidenceComparisonSlotsProps {
  row: EvidenceReviewComparisonViewRow;
  layout: EvidenceRowLayout;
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
 * An AC card without a full Before/After pair: only the proof it has, whether one side, the
 * recorded sub-clip or a proof image. An absent capture takes no slot.
 */
export function EvidenceComparisonSlots({
  row,
  layout,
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
  const { clip } = layout;
  const captures = [
    ...layout.sides.flatMap((role) => {
      const media = role === 'before' ? row.selectedBefore : row.selectedAfter;
      return media ? [{ role, label: role === 'before' ? 'Before' : 'After', media }] : [];
    }),
    ...(layout.lead ? [{ role: 'proof' as const, label: 'Proof', media: layout.lead }] : []),
  ];
  const clipKey = inlineClipKey(claimId);
  const clipPath = clip ? evidenceModel.artifactPath(clip.videoPath) : '';
  return (
    <>
      {clip ? (
        <EvidenceInlineClipPreview
          claimId={claimId}
          clip={clip}
          uri={artifactUrl(clipPath)}
          sha256={artifactMetaByPath.get(clipPath)?.sha256}
          authHeaders={authHeaders}
          active={activeInlineKey === clipKey}
          onActivate={() => onInlineClip({ type: 'activate', key: clipKey })}
          onOpenFullscreen={() => {
            onInlineClip({ type: 'clear' });
            const selection = evidenceModel.selectClaim(claimId);
            const index = evidenceClipIndex(selection?.clips ?? [], clip);
            if (index >= 0) evidenceModel.cueClip(index);
            open(clipPath);
          }}
        />
      ) : null}
      {captures.map(({ role, label, media }) => {
        const converted = comparisonArtifact(media, artifactUrl(media.artifactPath));
        const testId = `companion-evidence-comparison-${claimId}-${role}`;
        const key = inlineMediaKey(claimId, role);
        return (
          <View key={role} style={styles.slot}>
            <Text style={styles.title}>{label}</Text>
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
            {media.limitation ? <Text style={styles.subtitle}>{media.limitation}</Text> : null}
            {onAnnotateVisual && media.mediaType === 'image' ? (
              <AnnotateCapture
                testID={`companion-evidence-annotate-${claimId}-${role}`}
                action="Annotate"
                label={`${claimId} · ${label}`}
                media={converted}
                runId={runId}
                authHeaders={authHeaders}
                artifactMetaByPath={artifactMetaByPath}
                onAnnotateVisual={onAnnotateVisual}
              />
            ) : null}
          </View>
        );
      })}
      {evidenceModel.comparisonFilter === 'all' &&
      layout.sides.length === 1 &&
      layout.sides[0] === 'before' ? (
        <Text style={styles.subtitle}>No qualified After capture</Text>
      ) : null}
    </>
  );
}

/** Opens the annotator on one retained image, with the source it was captured from. */
export function AnnotateCapture({
  testID,
  action,
  label,
  media,
  runId,
  authHeaders,
  artifactMetaByPath,
  onAnnotateVisual,
}: {
  testID: string;
  action: string;
  label: string;
  media: ReturnType<typeof comparisonArtifact>;
  runId: string;
  authHeaders?: ArtifactHttpHeaders;
  artifactMetaByPath: ReadonlyMap<string, ArtifactManifestEntry>;
  onAnnotateVisual(target: UniversalImageTarget): void;
}) {
  const meta = artifactMetaByPath.get(media.artifactPath);
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      style={styles.action}
      onPress={() =>
        onAnnotateVisual({
          uri: media.url,
          label,
          artifactPath: media.artifactPath,
          runId,
          recipeRunId: media.recipeRunId ?? meta?.recipeRunId,
          bundleDigest: meta?.bundleDigest,
          headers: authHeaders,
          sha256: meta?.sha256,
        })
      }
    >
      <Text style={styles.actionText}>{action}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  slot: { gap: spacing.xs, marginTop: spacing.sm },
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
    alignSelf: 'flex-start',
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
