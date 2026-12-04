import { Ionicons } from '@expo/vector-icons';
import * as Linking from 'expo-linking';
import { useRouter, useSegments } from 'expo-router';
import React, { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { type Clip, clipArtifactShortBadge } from '@farmslot/protocol';

import { openResolvedClipLink, resolveActionableClipLink } from '../../lib/clip-link';
import { colors, fonts, radii, spacing } from '../../lib/theme';

import { useClipOpenContext, useClips } from './use-clips';

export const CLIP_BANNER_SHOWN_MS = 4000;
export const CLIP_BANNER_ACTIONABLE_SHOWN_MS = 6000;

export function clipBannerDurationMs(clip: Clip): number {
  return resolveActionableClipLink(clip.text)
    ? CLIP_BANNER_ACTIONABLE_SHOWN_MS
    : CLIP_BANNER_SHOWN_MS;
}

export function ClipBannerCard({
  clip,
  topOffset,
  onOpenClipboard,
  onOpenLink,
}: {
  clip: Clip;
  topOffset: number;
  onOpenClipboard: () => void;
  onOpenLink: (text: string) => void;
}) {
  const isArtifact = clip.kind === 'artifact' && Boolean(clip.artifact);
  const actionable = isArtifact ? undefined : resolveActionableClipLink(clip.text);
  const title = isArtifact
    ? 'New artifact'
    : actionable?.kind === 'in-app'
      ? 'New Farmslot link'
      : clip.kind === 'link' || actionable
        ? 'New link'
        : 'New clip';
  const primaryText =
    clip.label ??
    (isArtifact ? clip.artifact?.fileName : undefined) ??
    actionable?.subtitle ??
    clip.text;
  const secondaryText = isArtifact
    ? [clipArtifactShortBadge(clip.artifact!.contentType), clip.source ?? clip.principalId]
        .filter(Boolean)
        .join(' · ')
    : clip.label && actionable
      ? actionable.subtitle
      : undefined;

  return (
    <View testID="clip-banner" style={[styles.banner, { top: topOffset }]}>
      <Pressable
        testID="clip-banner-body"
        accessibilityRole="button"
        accessibilityLabel={`New clip: ${clip.label ?? actionable?.subtitle ?? 'clip'}. Open Clipboard`}
        style={styles.body}
        onPress={onOpenClipboard}
      >
        <Text style={styles.title}>{title}</Text>
        <Text style={styles.label} numberOfLines={1}>
          {primaryText}
        </Text>
        {secondaryText ? (
          <Text style={styles.subtitle} numberOfLines={1}>
            {secondaryText}
          </Text>
        ) : null}
      </Pressable>
      {actionable ? (
        <Pressable
          testID="clip-banner-open"
          accessibilityRole="button"
          accessibilityLabel={
            actionable.kind === 'in-app'
              ? `Open ${clip.label ?? actionable.subtitle} in app`
              : `Open ${clip.label ?? actionable.host}`
          }
          style={styles.openButton}
          onPress={() => onOpenLink(clip.text)}
        >
          <Ionicons
            name={actionable.kind === 'in-app' ? 'arrow-forward-outline' : 'open-outline'}
            size={15}
            color={colors.bgBase}
          />
          <Text style={styles.openText}>{actionable.kind === 'in-app' ? 'Go' : 'Open'}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/** A short banner when a clip arrives while the app is open; tap opens Clipboard or the link directly. */
export function ClipBanner() {
  const state = useClips();
  const router = useRouter();
  const segments = useSegments();
  const insets = useSafeAreaInsets();
  const { workspaceKey, authorityEpoch } = useClipOpenContext();
  const seen = useRef<Set<string> | undefined>(undefined);
  const [clip, setClip] = useState<Clip>();

  useEffect(() => {
    // Only a current gateway answer counts: saved clips from an earlier session are not news.
    if (state.status !== 'ready' || !state.data) return;
    const clips = state.data.clips;
    if (!seen.current) {
      seen.current = new Set(clips.map(({ id }) => id));
      return;
    }
    const seenIds = seen.current;
    const fresh = clips.find(({ id }) => !seenIds.has(id));
    for (const { id } of clips) seenIds.add(id);
    if (fresh) setClip(fresh);
  }, [state]);

  useEffect(() => {
    if (!clip) return;
    const timer = setTimeout(() => setClip(undefined), clipBannerDurationMs(clip));
    return () => clearTimeout(timer);
  }, [clip]);

  if (!clip || segments.at(-1) === 'clipboard') return null;
  return (
    <ClipBannerCard
      clip={clip}
      topOffset={insets.top + spacing.md}
      onOpenClipboard={() => {
        setClip(undefined);
        router.push('/clipboard');
      }}
      onOpenLink={(text) => {
        setClip(undefined);
        void openResolvedClipLink(text, {
          pushRoute: (href) => router.push(href),
          openExternal: (href) => Linking.openURL(href),
          workspaceKey,
          authorityEpoch,
        }).then((result) => {
          if (!result.ok) Alert.alert('Could not open link', result.error);
        });
      }}
    />
  );
}

const styles = StyleSheet.create({
  banner: {
    position: 'absolute',
    left: spacing.lg,
    right: spacing.lg,
    zIndex: 300,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    backgroundColor: colors.bgCard,
    borderColor: colors.accent,
    borderWidth: 1,
    borderRadius: radii.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  body: { flex: 1, gap: spacing.xs },
  title: { color: colors.accentHover, fontSize: fonts.sizeXs, fontWeight: '700' },
  label: { color: colors.textPrimary, fontSize: fonts.sizeMd },
  subtitle: { color: colors.textSecondary, fontSize: fonts.sizeXs },
  openButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.accent,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  openText: { color: colors.bgBase, fontSize: fonts.sizeSm, fontWeight: '700' },
});
