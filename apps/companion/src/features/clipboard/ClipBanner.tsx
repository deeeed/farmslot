import { Ionicons } from '@expo/vector-icons';
import * as Linking from 'expo-linking';
import { useRouter, useSegments } from 'expo-router';
import React, { useEffect, useRef, useState } from 'react';
import { Alert, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { dropArtifactShortBadge, type DropItem } from '@farmslot/protocol';

import { openResolvedDropLink, resolveActionableDropLink } from '../../lib/clip-link';
import { colors, fonts, radii, spacing } from '../../lib/theme';

import { useDropOpenContext, useDrops } from './use-clips';

export const DROP_BANNER_SHOWN_MS = 4000;
export const DROP_BANNER_ACTIONABLE_SHOWN_MS = 6000;
export const CLIP_BANNER_SHOWN_MS = DROP_BANNER_SHOWN_MS;
export const CLIP_BANNER_ACTIONABLE_SHOWN_MS = DROP_BANNER_ACTIONABLE_SHOWN_MS;

export function dropBannerDurationMs(drop: DropItem): number {
  return resolveActionableDropLink(drop.text)
    ? DROP_BANNER_ACTIONABLE_SHOWN_MS
    : DROP_BANNER_SHOWN_MS;
}
export const clipBannerDurationMs = dropBannerDurationMs;

export function ClipBannerCard({
  clip,
  topOffset,
  onOpenClipboard,
  onOpenLink,
}: {
  clip: DropItem;
  topOffset: number;
  onOpenClipboard: () => void;
  onOpenLink: (text: string) => void;
}) {
  const isArtifact = clip.kind === 'artifact' && Boolean(clip.artifact);
  const actionable = isArtifact ? undefined : resolveActionableDropLink(clip.text);
  const title = isArtifact
    ? 'Dropped to Farm'
    : actionable?.kind === 'in-app'
      ? 'New Farmslot link'
      : clip.kind === 'link' || actionable
        ? 'New link'
        : 'Dropped to Farm';
  const primaryText =
    clip.label ??
    (isArtifact ? clip.artifact?.fileName : undefined) ??
    actionable?.subtitle ??
    clip.text;
  const secondaryText = isArtifact
    ? [dropArtifactShortBadge(clip.artifact!.contentType), clip.source ?? clip.principalId]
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
        accessibilityLabel={`Dropped to Farm: ${clip.label ?? actionable?.subtitle ?? 'drop'}. Open Drop`}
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
export const DropBannerCard = ClipBannerCard;

/** A short banner when a drop arrives while the app is open; tap opens Drops or the link directly. */
export function ClipBanner() {
  const state = useDrops();
  const router = useRouter();
  const segments = useSegments();
  const insets = useSafeAreaInsets();
  const { workspaceKey, authorityEpoch, gatewayUrl } = useDropOpenContext();
  const seen = useRef<Set<string> | undefined>(undefined);
  const [drop, setDrop] = useState<DropItem>();

  useEffect(() => {
    // Only a current gateway answer counts: saved drops from an earlier session are not news.
    if (state.status !== 'ready' || !state.data) return;
    const drops = state.data.clips;
    if (!seen.current) {
      seen.current = new Set(drops.map(({ id }) => id));
      return;
    }
    const seenIds = seen.current;
    const fresh = drops.find(({ id }) => !seenIds.has(id));
    for (const { id } of drops) seenIds.add(id);
    if (fresh) setDrop(fresh);
  }, [state]);

  useEffect(() => {
    if (!drop) return;
    const timer = setTimeout(() => setDrop(undefined), dropBannerDurationMs(drop));
    return () => clearTimeout(timer);
  }, [drop]);

  const currentSegment = segments.at(-1);
  if (!drop || currentSegment === 'drops' || currentSegment === 'clipboard') return null;
  return (
    <ClipBannerCard
      clip={drop}
      topOffset={insets.top + spacing.md}
      onOpenClipboard={() => {
        setDrop(undefined);
        router.push('/drops');
      }}
      onOpenLink={(text) => {
        setDrop(undefined);
        void openResolvedDropLink(text, {
          pushRoute: (href) => router.push(href),
          openExternal: (href) => Linking.openURL(href),
          gatewayUrl,
          workspaceKey,
          authorityEpoch,
        }).then((result) => {
          if (!result.ok) Alert.alert('Could not open link', result.error);
        });
      }}
    />
  );
}
export const DropBanner = ClipBanner;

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
