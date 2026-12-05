import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import * as Linking from 'expo-linking';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import Animated, { useAnimatedRef } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { dropArtifactShortBadge, type DropItem, dropTextLinkParts } from '@farmslot/protocol';

import { ScrollJumpControls, useScrollJumpTracking } from '../../components/ScrollJumpControls';
import { useShownMarker } from '../../hooks/useShownMarker';
import {
  openResolvedDropLink,
  resolveActionableDropLink,
  resolveDropLink,
} from '../../lib/clip-link';
import { baseStyles, colors, fonts, radii, spacing } from '../../lib/theme';

import { ClipArtifactModal } from './ClipArtifactModal';
import {
  deriveDropSources,
  DROP_KIND_FILTERS,
  dropArtifactViewerPathForItem,
  dropArtifactViewerUrl,
  type DropKindFilter,
  filterDrops,
  findRequestedArtifactDrop,
  formatArtifactBytes,
  formatRelativeDropTime,
  normalizeDropRouteParam,
} from './clipboard-model';
import { useDropOpenContext, useDrops } from './use-clips';

/** Artifacts, links, and copy-ready snippets agents sent with `farmslot drop`, newest first. */
export default function ClipboardScreen() {
  useShownMarker('companion-screen-drops');
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ drop?: string | string[] }>();
  const requestedDropKey = normalizeDropRouteParam(params.drop);
  const state = useDrops();
  const { workspaceKey, authorityEpoch, gatewayUrl, authHeaders } = useDropOpenContext();
  const drops = useMemo(() => state.data?.clips ?? [], [state.data?.clips]);
  const initialRequestedDrop = findRequestedArtifactDrop(drops, requestedDropKey);
  const openedDropParamRef = useRef<string | undefined>(
    initialRequestedDrop ? requestedDropKey : undefined,
  );
  const [copiedId, setCopiedId] = useState('');
  const [error, setError] = useState('');
  const [kindFilter, setKindFilter] = useState<DropKindFilter>('all');
  const [sourceFilter, setSourceFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeArtifactDrop, setActiveArtifactDrop] = useState<DropItem | null>(
    () => initialRequestedDrop ?? null,
  );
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

  useEffect(() => {
    if (!requestedDropKey) {
      openedDropParamRef.current = undefined;
      return;
    }
    if (openedDropParamRef.current === requestedDropKey) return;
    const match = findRequestedArtifactDrop(drops, requestedDropKey);
    if (!match) return;
    openedDropParamRef.current = requestedDropKey;
    setActiveArtifactDrop(match);
  }, [drops, requestedDropKey]);

  const sources = useMemo(() => deriveDropSources(drops), [drops]);
  const activeSourceFilter = sourceFilter && sources.includes(sourceFilter) ? sourceFilter : '';
  const filtered = useMemo(
    () =>
      filterDrops(drops, {
        kind: kindFilter,
        source: activeSourceFilter,
        search: searchQuery,
      }),
    [activeSourceFilter, drops, kindFilter, searchQuery],
  );

  const artifacts = filtered.filter((drop) => drop.kind === 'artifact' && Boolean(drop.artifact));
  const links = filtered.filter((drop) => drop.kind === 'link');
  const texts = filtered.filter((drop) => drop.kind === 'text');
  const hasActiveFilter =
    kindFilter !== 'all' || Boolean(activeSourceFilter) || Boolean(searchQuery.trim());

  const copyValue = (dropId: string, value: string) =>
    Clipboard.setStringAsync(value).then(
      () => {
        setError('');
        setCopiedId(dropId);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopiedId(''), 1500);
      },
      (reason: unknown) =>
        setError(`Copy failed: ${reason instanceof Error ? reason.message : String(reason)}`),
    );

  const copy = (drop: DropItem) => copyValue(drop.id, drop.text);

  const copyArtifactLink = (drop: DropItem) => {
    const link = dropArtifactViewerUrl(gatewayUrl, drop) ?? dropArtifactViewerPathForItem(drop);
    return copyValue(drop.id, link);
  };

  // Opens only validated http(s) URLs externally or allowlisted Farmslot deep links in-app.
  const open = async (text: string) => {
    const result = await openResolvedDropLink(text, {
      pushRoute: (href) => router.push(href),
      openExternal: (href) => Linking.openURL(href),
      workspaceKey,
      authorityEpoch,
    });
    if (result.ok) setError('');
    else setError(result.error);
  };

  const copyButton = (
    drop: DropItem,
    variant: 'primary' | 'secondary' = 'primary',
    options?: { label?: string; onPress?: () => void },
  ) => {
    const isSecondary = variant === 'secondary';
    const iconColor = isSecondary ? colors.textPrimary : colors.bgBase;
    const idleLabel = options?.label ?? 'Copy';
    return (
      <Pressable
        testID={`clip-copy-${drop.id}`}
        accessibilityRole="button"
        accessibilityLabel={`${idleLabel} ${drop.label ?? 'drop'}`}
        style={isSecondary ? styles.copySecondary : styles.copy}
        onPress={() => void (options?.onPress ? options.onPress() : copy(drop))}
      >
        <Ionicons
          name={copiedId === drop.id ? 'checkmark' : 'copy-outline'}
          size={16}
          color={iconColor}
        />
        <Text style={isSecondary ? styles.copySecondaryText : styles.copyText}>
          {copiedId === drop.id ? 'Copied' : idleLabel}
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

  const renderAttribution = (drop: DropItem) => {
    const parts = [drop.source ?? drop.principalId, drop.sourceKind].filter(Boolean);
    return parts.join(' · ');
  };

  return (
    <View style={baseStyles.container}>
      <Animated.ScrollView
        ref={scrollRef}
        testID="companion-screen-drops"
        style={baseStyles.container}
        onScroll={scrollHandler}
        onContentSizeChange={onContentSizeChange}
        onLayout={onLayout}
        scrollEventThrottle={16}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xxxl }]}
      >
        {state.error ? <Text style={styles.error}>{state.error.message}</Text> : null}
        {error ? <Text style={styles.error}>{error}</Text> : null}

        {drops.length > 0 ? (
          <View style={styles.filterBlock}>
            <View style={styles.searchRow}>
              <Ionicons name="search-outline" size={16} color={colors.textMuted} />
              <TextInput
                testID="clip-search-input"
                style={styles.searchInput}
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder="Search drops, labels, tags, lanes…"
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
              {DROP_KIND_FILTERS.map((entry) => {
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
          <Text style={styles.hint}>Loading drops…</Text>
        ) : drops.length === 0 ? (
          <Text style={styles.hint}>
            No drops yet. Agents send HTML boards, links, and snippets with farmslot drop; the last
            50 stay here.
          </Text>
        ) : filtered.length === 0 && hasActiveFilter ? (
          <View style={styles.emptyFilter}>
            <Text style={styles.hint}>No drops match the current filter.</Text>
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
        {artifacts.map((drop) => {
          const artifact = drop.artifact!;
          const badge = dropArtifactShortBadge(artifact.contentType);
          const title = drop.label ?? artifact.fileName ?? 'Artifact';
          const relativeTime = formatRelativeDropTime(drop.updatedAt ?? drop.createdAt);
          return (
            <View key={drop.id} style={styles.artifactCard} testID={`clip-artifact-${drop.id}`}>
              <View style={styles.artifactHead}>
                <View style={styles.kindBadge}>
                  <Text style={styles.kindBadgeText}>{badge}</Text>
                </View>
                <View style={styles.headText}>
                  <Text style={styles.label} numberOfLines={1}>
                    {title}
                  </Text>
                  <Text style={styles.meta} numberOfLines={1}>
                    {renderAttribution(drop)}
                    {drop.slug ? ` · /${drop.slug}` : ''} ·{' '}
                    {formatArtifactBytes(artifact.byteLength)}
                    {relativeTime ? ` · ${relativeTime}` : ''}
                  </Text>
                </View>
              </View>
              {renderTags(drop.tags)}
              <View style={styles.linkActions}>
                <Pressable
                  testID={`clip-open-${drop.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`Open ${title}`}
                  style={styles.openButton}
                  onPress={() => setActiveArtifactDrop(drop)}
                >
                  <Ionicons name="browsers-outline" size={16} color={colors.bgBase} />
                  <Text style={styles.openButtonText}>Open</Text>
                </Pressable>
                {copyButton(drop, 'secondary', {
                  label: 'Copy link',
                  onPress: () => void copyArtifactLink(drop),
                })}
              </View>
            </View>
          );
        })}

        {links.length ? <Text style={styles.section}>Links</Text> : null}
        {links.map((drop) => {
          const resolved = resolveDropLink(drop.text);
          const actionable =
            resolved && resolved.kind !== 'unsupported-deeplink' ? resolved : undefined;
          const subtitle = actionable ? actionable.subtitle : 'Unsupported link';
          return (
            <View key={drop.id} style={styles.linkCard} testID={`clip-link-${drop.id}`}>
              <Pressable
                accessibilityRole="link"
                style={styles.linkBody}
                onPress={() => void open(drop.text)}
              >
                <Text style={styles.label} numberOfLines={1}>
                  {drop.label ?? actionable?.subtitle ?? drop.text}
                </Text>
                <Text style={styles.meta} numberOfLines={1}>
                  {subtitle} · {renderAttribution(drop)}
                </Text>
              </Pressable>
              {renderTags(drop.tags)}
              <View style={styles.linkActions}>
                {actionable ? (
                  <Pressable
                    testID={`clip-open-${drop.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={
                      actionable.kind === 'in-app'
                        ? `Open ${drop.label ?? actionable.subtitle} in app`
                        : `Open ${drop.label ?? actionable.host}`
                    }
                    style={styles.openButton}
                    onPress={() => void open(drop.text)}
                  >
                    <Ionicons
                      name={actionable.kind === 'in-app' ? 'arrow-forward-outline' : 'open-outline'}
                      size={16}
                      color={colors.bgBase}
                    />
                    <Text style={styles.openButtonText}>{actionable.label}</Text>
                  </Pressable>
                ) : null}
                {copyButton(drop, actionable ? 'secondary' : 'primary')}
              </View>
            </View>
          );
        })}

        {texts.length ? <Text style={styles.section}>Snippets</Text> : null}
        {texts.map((drop) => (
          <View key={drop.id} style={styles.textCard} testID={`clip-text-${drop.id}`}>
            <View style={styles.head}>
              <View style={styles.headText}>
                <Text style={styles.label} numberOfLines={1}>
                  {drop.label ?? 'Drop'}
                </Text>
                <Text style={styles.meta} numberOfLines={1}>
                  {renderAttribution(drop)} · {new Date(drop.createdAt).toLocaleString()}
                </Text>
              </View>
              {copyButton(drop)}
            </View>
            {renderTags(drop.tags)}
            <Text style={styles.body} selectable numberOfLines={12}>
              {resolveActionableDropLink(drop.text) ? (
                <Text
                  style={styles.inlineLink}
                  onPress={() => void open(drop.text)}
                  accessibilityRole="link"
                >
                  {drop.text.trim()}
                </Text>
              ) : (
                dropTextLinkParts(drop.text).map((part, index) => {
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
        clip={activeArtifactDrop}
        gatewayUrl={gatewayUrl}
        authHeaders={authHeaders}
        onClose={() => setActiveArtifactDrop(null)}
        onCopyLink={(drop) => void copyArtifactLink(drop)}
        copied={Boolean(activeArtifactDrop && copiedId === activeArtifactDrop.id)}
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
