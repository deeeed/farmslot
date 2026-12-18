import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Modal, Platform, Pressable, StatusBar, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';

import { dropArtifactShortBadge, type DropItem } from '@farmslot/protocol';

import { resolveDropLink } from '../../lib/clip-link';
import type { GatewayHttpAuthHeaders } from '../../lib/gateway-http-auth';
import { colors, fonts, radii, spacing } from '../../lib/theme';

import {
  dropArtifactContentUrl,
  formatArtifactBytes,
  isAllowedDropArtifactWebViewUrl,
  isMarkdownDropArtifact,
} from './clipboard-model';
import { ClipMarkdownBody } from './ClipMarkdownBody';

export interface ClipArtifactModalProps {
  clip: DropItem | null;
  gatewayUrl?: string;
  authHeaders?: GatewayHttpAuthHeaders;
  onClose: () => void;
  onCopyLink?: (clip: DropItem) => void;
  /** Opens a link tapped inside a rendered markdown drop. */
  onOpenLink: (href: string) => void;
  copied?: boolean;
}

/** Fullscreen viewer: native markdown for Markdown drops, a sandboxed WebView for HTML, SVG and images. */
export function ClipArtifactModal({
  clip,
  gatewayUrl,
  authHeaders,
  onClose,
  onCopyLink,
  onOpenLink,
  copied,
}: ClipArtifactModalProps) {
  const insets = useSafeAreaInsets();
  if (!clip?.artifact) return null;

  const contentUrl = dropArtifactContentUrl(gatewayUrl, clip);
  const badge = dropArtifactShortBadge(clip.artifact.contentType);
  const title = clip.label ?? clip.artifact.fileName ?? 'Drop Artifact';
  const sourceText = [clip.source ?? clip.principalId, clip.sourceKind].filter(Boolean).join(' · ');
  const hasHeaders = Boolean(authHeaders && Object.keys(authHeaders).length > 0);
  const allowScripts = clip.artifact.contentType === 'text/html';
  const topInset = Math.max(
    insets.top,
    Platform.OS === 'ios' ? 48 : (StatusBar.currentHeight ?? 0),
  );

  return (
    <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={onClose}>
      <View
        testID="clip-artifact-modal"
        style={[styles.container, { paddingTop: topInset, paddingBottom: insets.bottom }]}
      >
        <View style={styles.header}>
          <View style={styles.badge}>
            <Text style={styles.badgeText}>{badge}</Text>
          </View>
          <View style={styles.titleWrap}>
            <Text style={styles.title} numberOfLines={1}>
              {title}
            </Text>
            <Text style={styles.subtitle} numberOfLines={1}>
              {sourceText} · {formatArtifactBytes(clip.artifact.byteLength)}
            </Text>
          </View>
          {onCopyLink ? (
            <Pressable
              testID="clip-artifact-modal-copy"
              accessibilityRole="button"
              accessibilityLabel="Copy drop link"
              style={styles.iconButton}
              onPress={() => onCopyLink(clip)}
            >
              <Ionicons
                name={copied ? 'checkmark' : 'link-outline'}
                size={18}
                color={colors.textPrimary}
              />
            </Pressable>
          ) : null}
          <Pressable
            testID="clip-artifact-modal-close"
            accessibilityRole="button"
            accessibilityLabel="Close drop viewer"
            style={styles.closeButton}
            onPress={onClose}
          >
            <Text style={styles.closeText}>Close</Text>
          </Pressable>
        </View>

        {contentUrl && isMarkdownDropArtifact(clip) ? (
          <ClipMarkdownBody
            key={contentUrl}
            contentUrl={contentUrl}
            authHeaders={authHeaders}
            onLinkPress={(href) => {
              // An in-app route leaves the full-screen viewer; an external link opens over it.
              if (resolveDropLink(href, gatewayUrl)?.kind === 'in-app') onClose();
              onOpenLink(href);
            }}
          />
        ) : contentUrl ? (
          <WebView
            testID="clip-artifact-webview"
            source={hasHeaders ? { uri: contentUrl, headers: authHeaders } : { uri: contentUrl }}
            originWhitelist={['*']}
            javaScriptEnabled={allowScripts}
            domStorageEnabled={false}
            thirdPartyCookiesEnabled={false}
            sharedCookiesEnabled={false}
            setSupportMultipleWindows={false}
            onShouldStartLoadWithRequest={(req) =>
              isAllowedDropArtifactWebViewUrl(req.url, contentUrl)
            }
            style={styles.webview}
          />
        ) : (
          <View style={styles.emptyWrap}>
            <Text style={styles.emptyText}>
              Gateway URL unavailable. Reconnect to view this drop.
            </Text>
          </View>
        )}
      </View>
    </Modal>
  );
}
export const DropArtifactModal = ClipArtifactModal;

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bgBase,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    backgroundColor: colors.bgSurface,
    borderBottomWidth: 1,
    borderBottomColor: colors.bgCard,
  },
  badge: {
    backgroundColor: colors.accent + '25',
    borderColor: colors.accent + '55',
    borderWidth: 1,
    borderRadius: radii.sm,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
  },
  badgeText: {
    color: colors.accentHover,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
  },
  titleWrap: {
    flex: 1,
    gap: 2,
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '700',
  },
  subtitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
  },
  iconButton: {
    padding: spacing.sm,
    borderRadius: radii.sm,
    backgroundColor: colors.bgCard,
  },
  closeButton: {
    backgroundColor: colors.accent + '25',
    borderRadius: radii.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  closeText: {
    color: colors.accentHover,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  webview: {
    flex: 1,
    backgroundColor: colors.bgBase,
  },
  emptyWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
  },
  emptyText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeMd,
    textAlign: 'center',
  },
});
