import { useVideoPlayer, VideoView } from 'expo-video';
import React, { useMemo } from 'react';
import { Image, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { useArtifactSource } from '../hooks/useArtifactSource';
import {
  type ArtifactHttpHeaders,
  type ArtifactManifestEntry,
  classifyArtifact,
  formatBytes,
  type VisualArtifactPair,
} from '../lib/artifact-url';
import { colors, fonts, radii, spacing } from '../lib/theme';

import { BeforeAfterPreview } from './BeforeAfterPreview';

interface ArtifactCardProps {
  url: string;
  path: string;
  purpose?: string;
  type?: ArtifactManifestEntry['type'];
  label?: string;
  mimeType?: string;
  sizeBytes?: number;
  /** The manifest digest: a held copy plays from the device, offline too. */
  sha256?: string;
  onPressImage?: () => void;
  onAnnotateImage?: () => void;
  onPressVideo?: () => void;
  onPressDocument?: () => void;
  documentLabel?: string;
  documentHint?: string;
  authHeaders?: ArtifactHttpHeaders;
}

const PURPOSE_COLORS: Record<string, string> = {
  screenshot: colors.accent,
  'video-before': colors.statusWarn,
  'video-after': colors.statusOk,
  report: '#8b5cf6',
  recipe: '#06b6d4',
  review: '#f59e0b',
};

const VIDEO_FULLSCREEN_OPTIONS = { enable: true } as const;

const ArtifactImagePreview = React.memo(function ArtifactImagePreview({
  url,
  path,
  filename,
  height,
  authHeaders,
  sha256,
  onPressImage,
  onAnnotateImage,
}: {
  url: string;
  path: string;
  filename: string;
  height: number;
  authHeaders?: ArtifactHttpHeaders;
  sha256?: string;
  onPressImage?: () => void;
  onAnnotateImage?: () => void;
}) {
  const imageSource = useArtifactSource(url, authHeaders, sha256);
  const thumbnailStyle = useMemo(() => [styles.thumbnail, { height }], [height]);

  return (
    <View>
      <Pressable onPress={onPressImage}>
        <Image source={imageSource} style={thumbnailStyle} resizeMode="cover" />
      </Pressable>
      {onAnnotateImage ? (
        <Pressable
          testID={`companion-artifact-annotate-${path}`}
          accessibilityRole="button"
          accessibilityLabel={`Annotate ${filename}`}
          style={styles.videoOpenButton}
          onPress={onAnnotateImage}
        >
          <Text style={styles.videoOpenText}>Annotate</Text>
        </Pressable>
      ) : null}
    </View>
  );
});

export const ArtifactCard = React.memo(function ArtifactCard({
  url,
  path,
  purpose,
  type,
  label,
  mimeType,
  sizeBytes,
  sha256,
  onPressImage,
  onAnnotateImage,
  onPressVideo,
  onPressDocument,
  documentLabel,
  documentHint,
  authHeaders,
}: ArtifactCardProps) {
  const mediaType = classifyArtifact({ path, purpose: purpose ?? '', type, label, mimeType });
  const basename = path.split('/').pop() || path;
  const filename = label ? `${label} · ${basename}` : basename;
  const purposeColor = purpose ? (PURPOSE_COLORS[purpose] ?? colors.textMuted) : colors.textMuted;
  const { width } = useWindowDimensions();
  const thumbSize = (width - spacing.xl * 2 - spacing.md) / 2;
  const thumbHeight = thumbSize * 0.75;

  const cardStyle = useMemo(() => [styles.card, { width: thumbSize }], [thumbSize]);
  const documentThumbStyle = useMemo(
    () => [styles.documentThumb, { height: thumbHeight }],
    [thumbHeight],
  );
  const purposeBadgeStyle = useMemo(
    () => [styles.purposeBadge, { backgroundColor: purposeColor + '25' }],
    [purposeColor],
  );
  const purposeTextStyle = useMemo(
    () => [styles.purposeText, { color: purposeColor }],
    [purposeColor],
  );

  return (
    <View style={cardStyle}>
      {mediaType === 'image' && (
        <ArtifactImagePreview
          url={url}
          path={path}
          filename={filename}
          height={thumbHeight}
          authHeaders={authHeaders}
          sha256={sha256}
          onPressImage={onPressImage}
          onAnnotateImage={onAnnotateImage}
        />
      )}
      {mediaType === 'video' && (
        <VideoPlayer
          sha256={sha256}
          url={url}
          height={thumbHeight}
          authHeaders={authHeaders}
          onOpen={onPressVideo}
        />
      )}
      {mediaType === 'document' && (
        <Pressable style={documentThumbStyle} onPress={onPressDocument}>
          <Text style={styles.documentIcon}>{documentLabel ?? 'DOC'}</Text>
          <Text style={styles.documentHint}>{documentHint ?? 'Tap to read'}</Text>
        </Pressable>
      )}
      {mediaType === 'other' && (
        <View style={documentThumbStyle}>
          <Text style={styles.documentIcon}>FILE</Text>
        </View>
      )}
      <View style={styles.meta}>
        <Text style={styles.filename} numberOfLines={1}>
          {filename}
        </Text>
        <View style={styles.badgeRow}>
          {purpose && (
            <View style={purposeBadgeStyle}>
              <Text style={purposeTextStyle}>{purpose}</Text>
            </View>
          )}
          {sizeBytes != null && sizeBytes > 0 && (
            <Text style={styles.sizeText}>{formatBytes(sizeBytes)}</Text>
          )}
        </View>
      </View>
    </View>
  );
});

const VideoPlayer = React.memo(function VideoPlayer({
  url,
  height,
  onOpen,
  authHeaders,
  sha256,
}: {
  url: string;
  height: number;
  onOpen?: () => void;
  authHeaders?: ArtifactHttpHeaders;
  sha256?: string;
}) {
  const source = useArtifactSource(url, authHeaders, sha256);
  const player = useVideoPlayer(source);
  const videoStyle = useMemo(() => [styles.thumbnail, { height }], [height]);

  return (
    <View>
      <VideoView
        player={player}
        style={videoStyle}
        nativeControls
        fullscreenOptions={VIDEO_FULLSCREEN_OPTIONS}
        allowsPictureInPicture={false}
        contentFit="contain"
      />
      {onOpen && (
        <Pressable style={styles.videoOpenButton} onPress={onOpen}>
          <Text style={styles.videoOpenText}>Open</Text>
        </Pressable>
      )}
    </View>
  );
});

export type ArtifactPair = VisualArtifactPair;

export const ComparisonCard = React.memo(function ComparisonCard({
  pair,
  authHeaders,
  onOpenBefore,
  onOpenAfter,
}: {
  pair: ArtifactPair;
  authHeaders?: ArtifactHttpHeaders;
  onOpenBefore?: () => void;
  onOpenAfter?: () => void;
}) {
  return (
    <BeforeAfterPreview
      pair={pair}
      authHeaders={authHeaders}
      onOpenBefore={onOpenBefore}
      onOpenAfter={onOpenAfter}
      imageHeight={120}
    />
  );
});

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    overflow: 'hidden',
  },
  thumbnail: {
    width: '100%',
    backgroundColor: colors.bgInput,
  },
  documentThumb: {
    width: '100%',
    backgroundColor: colors.bgInput,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
  },
  documentIcon: {
    color: colors.textPrimary,
    fontSize: fonts.sizeLg,
    fontWeight: '800',
    letterSpacing: 1,
  },
  documentHint: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  meta: {
    padding: spacing.md,
  },
  filename: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '500',
  },
  badgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  purposeBadge: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 1,
    borderRadius: 3,
  },
  purposeText: {
    fontSize: 9,
    fontWeight: '600',
    textTransform: 'uppercase',
  },
  sizeText: {
    color: colors.textMuted,
    fontSize: 9,
  },
  videoOpenButton: {
    position: 'absolute',
    top: spacing.sm,
    right: spacing.sm,
    backgroundColor: 'rgba(0,0,0,0.62)',
    borderRadius: 999,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
  },
  videoOpenText: {
    color: '#fff',
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
});
