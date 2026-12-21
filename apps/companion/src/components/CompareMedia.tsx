import { useVideoPlayer, VideoView } from 'expo-video';
import React, { useState } from 'react';
import { type ImageStyle, Pressable, type StyleProp, StyleSheet, Text, View } from 'react-native';

import { useArtifactSource } from '../hooks/useArtifactSource';
import {
  type ArtifactHttpHeaders,
  type ArtifactManifestEntry,
  classifyArtifact,
} from '../lib/artifact-url';
import { colors, fonts } from '../lib/theme';

import { ArtifactImage } from './ArtifactImage';

/**
 * One Before/After capture. A video only allocates a player while `active`; an inactive video
 * with `onActivate` is a tappable placeholder so the caller keeps a single active decoder.
 */
export function CompareMedia<T extends ArtifactManifestEntry>({
  artifact,
  authHeaders,
  height,
  active,
  onActivate,
  imageStyle,
  testIdPrefix,
}: {
  artifact: T & { url: string };
  authHeaders?: ArtifactHttpHeaders;
  height: number;
  active: boolean;
  onActivate?: () => void;
  imageStyle?: StyleProp<ImageStyle>;
  testIdPrefix?: string;
}) {
  const mediaType = classifyArtifact(artifact);
  // Only an explicit tap starts playback; callers that mount the player for other reasons do not.
  const [playOnMount, setPlayOnMount] = useState(false);
  if (mediaType === 'video') {
    if (active)
      return (
        <ComparisonVideo
          artifact={artifact}
          authHeaders={authHeaders}
          height={height}
          playOnMount={playOnMount}
        />
      );
    return (
      <Pressable
        testID={testIdPrefix ? `${testIdPrefix}-video` : undefined}
        disabled={!onActivate}
        onPress={() => {
          setPlayOnMount(true);
          onActivate?.();
        }}
        accessibilityRole={onActivate ? 'button' : undefined}
        accessibilityLabel={onActivate ? `Play ${artifact.path} inline` : undefined}
        style={[styles.document, { height }]}
      >
        <Text style={[styles.documentKind, onActivate ? styles.playLabel : null]}>
          {onActivate ? 'Play video' : 'VIDEO'}
        </Text>
      </Pressable>
    );
  }
  if (mediaType === 'image') {
    return (
      <ArtifactImage
        artifact={artifact}
        uri={artifact.url}
        authHeaders={authHeaders}
        style={[styles.media, { height }, imageStyle]}
        resizeMode="contain"
      />
    );
  }
  return (
    <View style={[styles.document, { height }]}>
      <Text style={styles.documentKind}>{mediaType.toUpperCase()}</Text>
    </View>
  );
}

function ComparisonVideo<T extends ArtifactManifestEntry>({
  artifact,
  authHeaders,
  height,
  playOnMount,
}: {
  artifact: T & { url: string };
  authHeaders?: ArtifactHttpHeaders;
  height: number;
  playOnMount: boolean;
}) {
  const source = useArtifactSource(artifact.url, authHeaders, artifact.sha256);
  const player = useVideoPlayer(source, (value) => {
    if (playOnMount) value.play();
  });
  return (
    <VideoView
      player={player}
      style={[styles.media, { height }]}
      nativeControls
      fullscreenOptions={{ enable: true }}
      contentFit="contain"
    />
  );
}

const styles = StyleSheet.create({
  media: {
    backgroundColor: colors.bgInput,
    width: '100%',
  },
  document: {
    alignItems: 'center',
    backgroundColor: colors.bgInput,
    justifyContent: 'center',
    width: '100%',
  },
  documentKind: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
  },
  playLabel: {
    color: colors.accent,
    textTransform: 'uppercase',
  },
});
