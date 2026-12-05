import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import * as Linking from 'expo-linking';
import { useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import Animated, { useAnimatedRef } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  type Clip,
  clipArtifactShortBadge,
  clipTextLinkParts,
  clipViewerPath,
} from '@farmslot/protocol';

import { ScrollJumpControls, useScrollJumpTracking } from '../../components/ScrollJumpControls';
import { useShownMarker } from '../../hooks/useShownMarker';
import {
  openResolvedClipLink,
  resolveActionableClipLink,
  resolveClipLink,
} from '../../lib/clip-link';
import { baseStyles, colors, fonts, radii, spacing } from '../../lib/theme';

import { ClipArtifactModal } from './ClipArtifactModal';
import {
  clipArtifactViewerUrl,
  CLIPBOARD_KIND_FILTERS,
  type ClipboardKindFilter,
  deriveClipboardSources,
  filterClips,
  formatArtifactBytes,
  formatRelativeClipTime,
} from './clipboard-model';
import { useClipOpenContext, useClips } from './use-clips';

/** Artifacts, links, and copy-ready text agents sent with `farmslot clip`, newest first. */
export default function ClipboardScreen() {
  useShownMarker('companion-screen-clipboard');
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const state = useClips();
  const { workspaceKey, authorityEpoch, gatewayUrl, authHeaders } = useClipOpenContext();
  const [copiedId, setCopiedId] = useState('');
  const [error, setError] = useState('');
  const [kindFilter, setKindFilter] = useState<ClipboardKindFilter>('all');
  const [sourceFilter, setSourceFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeArtifactClip, setActiveArtifactClip] = useState<Clip | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const scrollRef = useAnimatedRef<Animated.ScrollView>();
  const { scrollY, contentHeight, viewportHeight, scrollHandler, onContentSizeChange, onLayout } =
    useScrollJumpTracking();
  const scrollToTop = useCallback(() => {
    scrollRef.current?.scrollTo({ y: 0, animated: true });
  }, [scrollRef]);
  const scrollToBottom = useCallback(() => {
    scrollRef.current?.scrollToEnd({ animated: true });
  }, [scrollRef]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const clips = useMemo(() => state.data?.clips ?? [], [state.data?.clips]);
  const sources = useMemo(() => deriveClipboardSources(clips), [clips]);
  const activeSourceFilter = sourceFilter && sources.includes(sourceFilter) ? sourceFilter : '';
  const filtered = useMemo(
    () =>
      filterClips(clips, {
        kind: kindFilter,
        source: activeSourceFilter,
        search: searchQuery,
      }),
    [activeSourceFilter, clips, kindFilter, searchQuery],
  );

  const artifacts = filtered.filter((clip) => clip.kind === 'artifact' && Boolean(clip.artifact));
  const links = filtered.filter((clip) => clip.kind === 'link');
  const texts = filtered.filter((clip) => clip.kind === 'text');
  const hasActiveFilter =
    kindFilter !== 'all' || Boolean(activeSourceFilter) || Boolean(searchQuery.trim());

  const copyValue = (clipId: string, value: string) =>
    Clipboard.setStringAsync(value).then(
      () => {
        setError('');
        setCopiedId(clipId);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopiedId(''), 1500);
      },
      (reason: unknown) =>
        setError(`Copy failed: ${reason instanceof Error ? reason.message : String(reason)}`),
    );

  const copy = (clip: Clip) => copyValue(clip.id, clip.text);

  const copyArtifactLink = (clip: Clip) => {
    const link = clipArtifactViewerUrl(gatewayUrl, clip) ?? clipViewerPath(clip);
    return copyValue(clip.id, link);
  };

  // Opens only validated http(s) URLs externally or allowlisted Farmslot deep links in-app.
  const open = async (text: string) => {
    const result = await openResolvedClipLink(text, {
      pushRoute: (href) => router.push(href),
      openExternal: (href) => Linking.openURL(href),
      workspaceKey,
      authorityEpoch,
    });
    if (result.ok) setError('');
    else setError(result.error);
  };

  const copyButton = (
    clip: Clip,
    variant: 'primary' | 'secondary' = 'primary',
    options?: { label?: string; onPress?: () => void },
  ) => {
    const isSecondary = variant === 'secondary';
    const iconColor = isSecondary ? colors.textPrimary : colors.bgBase;
    const idleLabel = options?.label ?? 'Copy';
    return (
      <Pressable
        testID={`clip-copy-${clip.id}`}
        accessibilityRole="button"
        accessibilityLabel={`${idleLabel} ${clip.label ?? 'clip'}`}
        style={isSecondary ? styles.copySecondary : styles.copy}
        onPress={() => void (options?.onPress ? options.onPress() : copy(clip))}
      >
        <Ionicons
          name={copiedId === clip.id ? 'checkmark' : 'copy-outline'}
          size={16}
          color={iconColor}
        />
        <Text style={isSecondary ? styles.copySecondaryText : styles.copyText}>
          {copiedId === clip.id ? 'Copied' : idleLabel}
        </Text>
      </Pressable>
    );
  };

  const renderTags = (tags?: string[]) => {
    if (!tags?.length) return null;
    return (
      <View style={styles.tagRow}>
        {tags.map((tag) => (
          <View key={tag} style={styles.tagChip}>
            <Text style={styles.tagChipText}>#{tag}</Text>
          </View>
        ))}
      </View>
    );
  };

  const renderAttribution = (clip: Clip) => {
    const parts = [clip.source ?? clip.principalId, clip.sourceKind].filter(Boolean);
    return parts.join(' · ');
  };

  return (
    <View style={baseStyles.container}>
      <Animated.ScrollView
        ref={scrollRef}
        testID="companion-screen-clipboard"
        style={baseStyles.container}
        onScroll={scrollHandler}
        onContentSizeChange={onContentSizeChange}
        onLayout={onLayout}
        scrollEventThrottle={16}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xxxl }]}
      >
        {state.error ? <Text style={styles.error}>{state.error.message}</Text> : null}
        {error ? <Text style={styles.error}>{error}</Text> : null}

        {clips.length > 0 ? (
          <View style={styles.filterBlock}>
            <View style={styles.searchRow}>
              <Ionicons name="search-outline" size={16} color={colors.textMuted} />
              <TextInput
                testID="clip-search-input"
                style={styles.searchInput}
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder="Search clips, labels, tags, lanes…"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
              />
              {searchQuery ? (
                <Pressable
                  testID="clip-search-clear"
                  accessibilityRole="button"
                  accessibilityLabel="Clear search"
                  onPress={() => setSearchQuery('')}
                >
                  <Ionicons name="close-circle" size={16} color={colors.textMuted} />
                </Pressable>
              ) : null}
            </View>

            <View style={styles.pillRow}>
              {CLIPBOARD_KIND_FILTERS.map((entry) => {
                const active = kindFilter === entry.id;
                return (
                  <Pressable
                    key={entry.id}
                    testID={`clip-filter-kind-${entry.id}`}
                    accessibilityRole="button"
                    style={[styles.pill, active && styles.pillActive]}
                    onPress={() => setKindFilter(entry.id)}
                  >
                    <Text style={[styles.pillText, active && styles.pillTextActive]}>
                      {entry.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {sources.length > 0 ? (
              <View style={styles.pillRow}>
                <Pressable
                  testID="clip-filter-source-all"
                  accessibilityRole="button"
                  style={[styles.sourcePill, !activeSourceFilter && styles.sourcePillActive]}
                  onPress={() => setSourceFilter('')}
                >
                  <Text
                    style={[
                      styles.sourcePillText,
                      !activeSourceFilter && styles.sourcePillTextActive,
                    ]}
                  >
                    All lanes
                  </Text>
                </Pressable>
                {sources.map((source) => {
                  const active = activeSourceFilter === source;
                  return (
                    <Pressable
                      key={source}
                      testID={`clip-filter-source-${source}`}
                      accessibilityRole="button"
                      style={[styles.sourcePill, active && styles.sourcePillActive]}
                      onPress={() => setSourceFilter(active ? '' : source)}
                    >
                      <Text style={[styles.sourcePillText, active && styles.sourcePillTextActive]}>
                        {source}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null}

        {state.status === 'loading' && !state.data ? (
          <Text style={styles.hint}>Loading clips…</Text>
        ) : clips.length === 0 ? (
          <Text style={styles.hint}>
            No clips yet. Agents send text, links, and artifacts with farmslot clip; the last 50
            stay here.
          </Text>
        ) : filtered.length === 0 && hasActiveFilter ? (
          <View style={styles.emptyFilter}>
            <Text style={styles.hint}>No clips match the current filter.</Text>
            <Pressable
              testID="clip-filter-reset"
              accessibilityRole="button"
              style={styles.copySecondary}
              onPress={() => {
                setKindFilter('all');
                setSourceFilter('');
                setSearchQuery('');
              }}
            >
              <Text style={styles.copySecondaryText}>Reset filters</Text>
            </Pressable>
          </View>
        ) : null}

        {artifacts.length ? <Text style={styles.section}>Artifacts</Text> : null}
        {artifacts.map((clip) => {
          const artifact = clip.artifact!;
          const badge = clipArtifactShortBadge(artifact.contentType);
          const title = clip.label ?? artifact.fileName ?? 'Artifact';
          const relativeTime = formatRelativeClipTime(clip.updatedAt ?? clip.createdAt);
          return (
            <View key={clip.id} style={styles.artifactCard} testID={`clip-artifact-${clip.id}`}>
              <View style={styles.artifactHead}>
                <View style={styles.kindBadge}>
                  <Text style={styles.kindBadgeText}>{badge}</Text>
                </View>
                <View style={styles.headText}>
                  <Text style={styles.label} numberOfLines={1}>
                    {title}
                  </Text>
                  <Text style={styles.meta} numberOfLines={1}>
                    {renderAttribution(clip)}
                    {clip.slug ? ` · /${clip.slug}` : ''} ·{' '}
                    {formatArtifactBytes(artifact.byteLength)}
                    {relativeTime ? ` · ${relativeTime}` : ''}
                  </Text>
                </View>
              </View>
              {renderTags(clip.tags)}
              <View style={styles.linkActions}>
                <Pressable
                  testID={`clip-open-${clip.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Open ${title}`}
                  style={styles.openButton}
                  onPress={() => setActiveArtifactClip(clip)}
                >
                  <Ionicons name="browsers-outline" size={16} color={colors.bgBase} />
                  <Text style={styles.openButtonText}>Open</Text>
                </Pressable>
                {copyButton(clip, 'secondary', {
                  label: 'Copy link',
                  onPress: () => void copyArtifactLink(clip),
                })}
              </View>
            </View>
          );
        })}

        {links.length ? <Text style={styles.section}>Links</Text> : null}
        {links.map((clip) => {
          const resolved = resolveClipLink(clip.text);
          const actionable =
            resolved && resolved.kind !== 'unsupported-deeplink' ? resolved : undefined;
          const subtitle = actionable ? actionable.subtitle : 'Unsupported link';
          return (
            <View key={clip.id} style={styles.linkCard} testID={`clip-link-${clip.id}`}>
              <Pressable
                accessibilityRole="link"
                style={styles.linkBody}
                onPress={() => void open(clip.text)}
              >
                <Text style={styles.label} numberOfLines={1}>
                  {clip.label ?? actionable?.subtitle ?? clip.text}
                </Text>
                <Text style={styles.meta} numberOfLines={1}>
                  {subtitle} · {renderAttribution(clip)}
                </Text>
              </Pressable>
              {renderTags(clip.tags)}
              <View style={styles.linkActions}>
                {actionable ? (
                  <Pressable
                    testID={`clip-open-${clip.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={
                      actionable.kind === 'in-app'
                        ? `Open ${clip.label ?? actionable.subtitle} in app`
                        : `Open ${clip.label ?? actionable.host}`
                    }
                    style={styles.openButton}
                    onPress={() => void open(clip.text)}
                  >
                    <Ionicons
                      name={actionable.kind === 'in-app' ? 'arrow-forward-outline' : 'open-outline'}
                      size={16}
                      color={colors.bgBase}
                    />
                    <Text style={styles.openButtonText}>{actionable.label}</Text>
                  </Pressable>
                ) : null}
                {copyButton(clip, actionable ? 'secondary' : 'primary')}
              </View>
            </View>
          );
        })}

        {texts.length ? <Text style={styles.section}>Clipboard</Text> : null}
        {texts.map((clip) => (
          <View key={clip.id} style={styles.textCard} testID={`clip-text-${clip.id}`}>
            <View style={styles.head}>
              <View style={styles.headText}>
                <Text style={styles.label} numberOfLines={1}>
                  {clip.label ?? 'Clip'}
                </Text>
                <Text style={styles.meta} numberOfLines={1}>
                  {renderAttribution(clip)} · {new Date(clip.createdAt).toLocaleString()}
                </Text>
              </View>
              {copyButton(clip)}
            </View>
            {renderTags(clip.tags)}
            <Text style={styles.body} selectable numberOfLines={12}>
              {resolveActionableClipLink(clip.text) ? (
                <Text
                  style={styles.inlineLink}
                  onPress={() => void open(clip.text)}
                  accessibilityRole="link"
                >
                  {clip.text.trim()}
                </Text>
              ) : (
                clipTextLinkParts(clip.text).map((part, index) => {
                  const { href } = part;
                  return href ? (
                    <Text
                      key={index}
                      style={styles.inlineLink}
                      onPress={() => void open(href)}
                      accessibilityRole="link"
                    >
                      {part.text}
                    </Text>
                  ) : (
                    part.text
                  );
                })
              )}
            </Text>
          </View>
        ))}
      </Animated.ScrollView>

      <ScrollJumpControls
        scrollY={scrollY}
        contentHeight={contentHeight}
        viewportHeight={viewportHeight}
        onScrollToTop={scrollToTop}
        onScrollToBottom={scrollToBottom}
      />

      <ClipArtifactModal
        clip={activeArtifactClip}
        gatewayUrl={gatewayUrl}
        authHeaders={authHeaders}
        onClose={() => setActiveArtifactClip(null)}
        onCopyLink={(clip) => void copyArtifactLink(clip)}
        copied={Boolean(activeArtifactClip && copiedId === activeArtifactClip.id)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.xl, gap: spacing.lg },
  filterBlock: { gap: spacing.sm },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  searchInput: {
    flex: 1,
    color: colors.textPrimary,
    fontSize: fonts.sizeSm,
    paddingVertical: 2,
  },
  pillRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  pill: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs,
    borderWidth: 1,
    borderColor: colors.bgSurface,
  },
  pillActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  pillText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  pillTextActive: {
    color: colors.bgBase,
  },
  sourcePill: {
    backgroundColor: colors.bgSurface,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 4,
    borderWidth: 1,
    borderColor: colors.bgCard,
  },
  sourcePillActive: {
    borderColor: colors.accent,
    backgroundColor: colors.accent + '22',
  },
  sourcePillText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  sourcePillTextActive: {
    color: colors.accentHover,
  },
  emptyFilter: {
    gap: spacing.md,
    alignItems: 'flex-start',
  },
  section: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
    textTransform: 'uppercase',
    marginTop: spacing.md,
  },
  hint: { color: colors.textSecondary, fontSize: fonts.sizeMd, lineHeight: 21 },
  error: { color: colors.statusFail, fontSize: fonts.sizeSm },
  artifactCard: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    padding: spacing.lg,
    gap: spacing.md,
    borderWidth: 1,
    borderColor: colors.accent + '35',
  },
  artifactHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
  },
  kindBadge: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent + '55',
    borderWidth: 1,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  kindBadgeText: {
    color: colors.accentHover,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  tagRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.xs,
  },
  tagChip: {
    backgroundColor: colors.bgSurface,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  tagChipText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
  },
  linkCard: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    padding: spacing.lg,
    gap: spacing.md,
  },
  textCard: {
    backgroundColor: colors.bgCard,
    borderRadius: radii.md,
    padding: spacing.lg,
    gap: spacing.md,
  },
  linkBody: { gap: spacing.xs },
  linkActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  headText: { flex: 1, gap: spacing.xs },
  label: { color: colors.textPrimary, fontSize: fonts.sizeMd, fontWeight: '700' },
  meta: { color: colors.textMuted, fontSize: fonts.sizeXs },
  body: { color: colors.textPrimary, fontSize: fonts.sizeSm, lineHeight: 18 },
  inlineLink: { color: colors.accentHover, textDecorationLine: 'underline' },
  openButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.accent,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  openButtonText: { color: colors.bgBase, fontSize: fonts.sizeSm, fontWeight: '700' },
  copy: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.accent,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  copyText: { color: colors.bgBase, fontSize: fonts.sizeSm, fontWeight: '700' },
  copySecondary: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    backgroundColor: colors.bgSurface,
    borderColor: colors.textMuted,
    borderWidth: 1,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  copySecondaryText: { color: colors.textPrimary, fontSize: fonts.sizeSm, fontWeight: '700' },
});
