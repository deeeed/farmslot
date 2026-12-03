import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import * as Linking from 'expo-linking';
import { useRouter } from 'expo-router';
import React, { useEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { type Clip, clipTextLinkParts } from '@farmslot/protocol';

import { useShownMarker } from '../../hooks/useShownMarker';
import {
  openResolvedClipLink,
  resolveActionableClipLink,
  resolveClipLink,
} from '../../lib/clip-link';
import { baseStyles, colors, fonts, radii, spacing } from '../../lib/theme';

import { useClipOpenContext, useClips } from './use-clips';

/** Links and copy-ready text agents sent with `farmslot clip`, newest first. */
export default function ClipboardScreen() {
  useShownMarker('companion-screen-clipboard');
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const state = useClips();
  const { workspaceKey, authorityEpoch } = useClipOpenContext();
  const [copiedId, setCopiedId] = useState('');
  const [error, setError] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const clips = state.data?.clips ?? [];
  const links = clips.filter((clip) => clip.kind === 'link');
  const texts = clips.filter((clip) => clip.kind !== 'link');

  const copy = (clip: Clip) =>
    Clipboard.setStringAsync(clip.text).then(
      () => {
        setError('');
        setCopiedId(clip.id);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopiedId(''), 1500);
      },
      (reason: unknown) =>
        setError(`Copy failed: ${reason instanceof Error ? reason.message : String(reason)}`),
    );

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

  const copyButton = (clip: Clip, variant: 'primary' | 'secondary' = 'primary') => {
    const isSecondary = variant === 'secondary';
    const iconColor = isSecondary ? colors.textPrimary : colors.bgBase;
    return (
      <Pressable
        testID={`clip-copy-${clip.id}`}
        accessibilityRole="button"
        accessibilityLabel={`Copy ${clip.label ?? 'clip'}`}
        style={isSecondary ? styles.copySecondary : styles.copy}
        onPress={() => void copy(clip)}
      >
        <Ionicons
          name={copiedId === clip.id ? 'checkmark' : 'copy-outline'}
          size={16}
          color={iconColor}
        />
        <Text style={isSecondary ? styles.copySecondaryText : styles.copyText}>
          {copiedId === clip.id ? 'Copied' : 'Copy'}
        </Text>
      </Pressable>
    );
  };

  return (
    <ScrollView
      testID="companion-screen-clipboard"
      style={baseStyles.container}
      contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + spacing.xxxl }]}
    >
      {state.error ? <Text style={styles.error}>{state.error.message}</Text> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {state.status === 'loading' && !state.data ? (
        <Text style={styles.hint}>Loading clips…</Text>
      ) : clips.length === 0 ? (
        <Text style={styles.hint}>
          No clips yet. Agents send them with farmslot clip; the last 20 stay here.
        </Text>
      ) : null}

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
                {subtitle} · {clip.source ?? clip.principalId}
              </Text>
            </Pressable>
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
                {clip.source ?? clip.principalId} · {new Date(clip.createdAt).toLocaleString()}
              </Text>
            </View>
            {copyButton(clip)}
          </View>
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
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.xl, gap: spacing.lg },
  section: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
    textTransform: 'uppercase',
    marginTop: spacing.md,
  },
  hint: { color: colors.textSecondary, fontSize: fonts.sizeMd, lineHeight: 21 },
  error: { color: colors.statusFail, fontSize: fonts.sizeSm },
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
