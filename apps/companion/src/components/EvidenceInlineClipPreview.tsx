import { useVideoPlayer, type VideoPlayer, VideoView } from 'expo-video';
import React, { useEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  confineEvidenceClipTime,
  evidenceClipPlayFromSec,
  type EvidenceClipWindow,
  evidenceClipWindow,
  type EvidenceReviewClip,
} from '@farmslot/adapter-sdk/evidence';

import { useArtifactSource } from '../hooks/useArtifactSource';
import type { ArtifactHttpHeaders } from '../lib/artifact-url';
import { colors, fonts, radii, spacing } from '../lib/theme';
import { videoSourceLoadDurationMs } from '../lib/video-source-load';

interface EvidenceInlineClipPreviewProps {
  claimId: string;
  clip: EvidenceReviewClip;
  /** Artifact URL of the clip's original recording. */
  uri: string;
  sha256?: string;
  authHeaders?: ArtifactHttpHeaders;
  /** Whether this card holds the workspace's single inline decoder. */
  active: boolean;
  onActivate(): void;
  onOpenFullscreen(): void;
}

/**
 * An AC's recorded sub-clip inside its card. Inactive cards render no player; the active card
 * plays only `[startMs, endMs]`, pausing and re-cueing to the start at the end.
 */
export function EvidenceInlineClipPreview({
  claimId,
  clip,
  uri,
  sha256,
  authHeaders,
  active,
  onActivate,
  onOpenFullscreen,
}: EvidenceInlineClipPreviewProps) {
  const [playOnLoad, setPlayOnLoad] = useState(false);
  useEffect(() => {
    if (!active) setPlayOnLoad(false);
  }, [active]);
  const window = evidenceClipWindow(clip);
  const testId = `companion-evidence-inline-clip-${claimId}`;
  return (
    <View style={styles.card} testID={testId}>
      <View style={styles.header}>
        <Text style={styles.title}>AC proof · recorded clip</Text>
        <Text style={styles.range} testID={`${testId}-range`}>
          {window?.label ?? ''}
        </Text>
      </View>
      <Text style={styles.caption}>{clip.caption}</Text>
      {active ? (
        <InlineClipPlayer
          clip={clip}
          uri={uri}
          sha256={sha256}
          authHeaders={authHeaders}
          playOnLoad={playOnLoad}
          testId={testId}
          onOpenFullscreen={onOpenFullscreen}
        />
      ) : (
        <View style={styles.actions}>
          {window?.playable ? (
            <Pressable
              testID={`${testId}-play`}
              accessibilityRole="button"
              style={styles.action}
              onPress={() => {
                setPlayOnLoad(true);
                onActivate();
              }}
            >
              <Text style={styles.actionText}>Play clip</Text>
            </Pressable>
          ) : null}
          <FullscreenButton testId={testId} onPress={onOpenFullscreen} />
        </View>
      )}
    </View>
  );
}

function FullscreenButton({ testId, onPress }: { testId: string; onPress(): void }) {
  return (
    <Pressable
      testID={`${testId}-fullscreen`}
      accessibilityRole="button"
      style={styles.action}
      onPress={onPress}
    >
      <Text style={styles.actionText}>Fullscreen</Text>
    </Pressable>
  );
}

function playClip(player: VideoPlayer, window: EvidenceClipWindow | null, fromStart: boolean) {
  if (!window?.playable) return;
  const from = fromStart ? window.startSec : evidenceClipPlayFromSec(window, player.currentTime);
  if (from !== player.currentTime) player.currentTime = from;
  player.play();
}

function InlineClipPlayer({
  clip,
  uri,
  sha256,
  authHeaders,
  playOnLoad,
  testId,
  onOpenFullscreen,
}: {
  clip: EvidenceReviewClip;
  uri: string;
  sha256?: string;
  authHeaders?: ArtifactHttpHeaders;
  playOnLoad: boolean;
  testId: string;
  onOpenFullscreen(): void;
}) {
  const source = useArtifactSource(uri, authHeaders, sha256);
  const player = useVideoPlayer(source, (value) => {
    value.timeUpdateEventInterval = 0.1;
    value.muted = true;
    value.loop = false;
  });
  const window = useRef(evidenceClipWindow(clip));
  const pendingPlay = useRef(playOnLoad);
  const [playing, setPlaying] = useState(false);
  const { startMs, momentMs, endMs } = clip;
  useEffect(() => {
    // Re-cue only when the window itself changes, not when a parent re-render rebuilds the clip.
    const times = { startMs, momentMs, endMs };
    window.current = evidenceClipWindow(times);
    const cue = (durationSec?: number) => {
      window.current = evidenceClipWindow(times, durationSec);
      if (!window.current) return;
      player.currentTime = window.current.cueSec;
      if (pendingPlay.current) {
        pendingPlay.current = false;
        playClip(player, window.current, false);
      }
    };
    if (player.status === 'readyToPlay') cue(player.duration > 0 ? player.duration : undefined);
    const loaded = player.addListener('sourceLoad', (event) => {
      const durationMs = videoSourceLoadDurationMs(source.uri, event);
      if (durationMs !== null) cue(durationMs / 1000);
    });
    const time = player.addListener('timeUpdate', ({ currentTime }) => {
      if (!window.current) return;
      const step = confineEvidenceClipTime(window.current, currentTime);
      if (step.action === 'none') return;
      if (step.action === 'stop') player.pause();
      player.currentTime = step.toSec;
    });
    // EOF can land a hair below a duration-clamped end without a confining time update.
    const ended = player.addListener('playToEnd', () => {
      player.pause();
      if (window.current) player.currentTime = window.current.startSec;
    });
    const state = player.addListener('playingChange', ({ isPlaying }) => setPlaying(isPlaying));
    return () => {
      loaded.remove();
      time.remove();
      ended.remove();
      state.remove();
    };
  }, [startMs, momentMs, endMs, player, source.uri]);
  return (
    <>
      <VideoView
        player={player}
        style={styles.video}
        nativeControls={false}
        contentFit="contain"
        testID={`${testId}-player`}
      />
      <View style={styles.actions}>
        {window.current?.playable ? (
          <>
            <Pressable
              testID={`${testId}-toggle`}
              accessibilityRole="button"
              style={styles.action}
              onPress={() => (playing ? player.pause() : playClip(player, window.current, false))}
            >
              <Text style={styles.actionText}>{playing ? 'Pause clip' : 'Play clip'}</Text>
            </Pressable>
            <Pressable
              testID={`${testId}-replay`}
              accessibilityRole="button"
              style={styles.action}
              onPress={() => playClip(player, window.current, true)}
            >
              <Text style={styles.actionText}>Replay clip</Text>
            </Pressable>
          </>
        ) : null}
        <FullscreenButton
          testId={testId}
          onPress={() => {
            player.pause();
            onOpenFullscreen();
          }}
        />
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: colors.bgInput,
    borderColor: colors.accent + '33',
    borderRadius: radii.md,
    borderWidth: 1,
    gap: spacing.xs,
    padding: spacing.sm,
  },
  header: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
    justifyContent: 'space-between',
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  range: {
    borderColor: colors.accent,
    borderRadius: 999,
    borderWidth: 1,
    color: colors.accent,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
    paddingHorizontal: spacing.sm,
  },
  caption: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
  },
  video: {
    backgroundColor: colors.bgBase,
    borderRadius: radii.sm,
    height: 200,
    width: '100%',
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  action: {
    borderColor: colors.accent + '55',
    borderRadius: radii.sm,
    borderWidth: 1,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  actionText: {
    color: colors.accent,
    fontSize: fonts.sizeXs,
    fontWeight: '800',
  },
});
