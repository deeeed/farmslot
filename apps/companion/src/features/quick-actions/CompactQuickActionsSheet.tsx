import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { SharedViewLink } from '@farmslot/protocol/surfaces/view-links';

import { BottomSheet } from '../../components/BottomSheet';
import { colors, fonts, radii, spacing } from '../../lib/theme';

export interface CompactQuickActionsSheetProps {
  visible?: boolean;
  screenLabel: string;
  link: SharedViewLink;
  feedback: string;
  hasVoiceTarget: boolean;
  copilotEnabled: boolean;
  modalOverlayExtra?: React.ReactNode;
  onClose: () => void;
  onCopyLink: () => void;
  onShareLink: () => void;
  onVoice: () => void;
  onOpenCopilot: () => void;
}

function CompactQuickActionsHeader({
  screenLabel,
  onClose,
}: {
  screenLabel: string;
  onClose: () => void;
}) {
  return (
    <View style={styles.header}>
      <View style={styles.titleRow}>
        <Text style={styles.title}>Quick Actions</Text>
        {screenLabel ? (
          <View style={styles.badge}>
            <Text style={styles.badgeText} numberOfLines={1}>
              {screenLabel}
            </Text>
          </View>
        ) : null}
      </View>
      <Pressable
        testID="compact-quick-actions-close"
        accessibilityRole="button"
        accessibilityLabel="Close quick actions"
        onPress={onClose}
        style={styles.closeButton}
      >
        <Ionicons name="close" size={16} color={colors.textSecondary} />
      </Pressable>
    </View>
  );
}

export function CompactQuickActionsSheet({
  visible = true,
  screenLabel,
  link,
  feedback,
  hasVoiceTarget,
  copilotEnabled,
  modalOverlayExtra,
  onClose,
  onCopyLink,
  onShareLink,
  onVoice,
  onOpenCopilot,
}: CompactQuickActionsSheetProps) {
  const insets = useSafeAreaInsets();
  const linkAvailable = link.status === 'available';

  return (
    <BottomSheet
      presentation="modal"
      visible={visible}
      enableBodyDrag
      onClose={onClose}
      useSafeAreaBottom={false}
      testID="compact-quick-actions-sheet"
      backdropTestID="compact-quick-actions-backdrop"
      backdropAccessibilityLabel="Close quick actions"
      backdropStyle={styles.backdrop}
      sheetStyle={[styles.sheet, { marginBottom: Math.max(insets.bottom + 8, 16) }]}
      grabberStyle={styles.handle}
      header={<CompactQuickActionsHeader screenLabel={screenLabel} onClose={onClose} />}
      modalOverlayExtra={modalOverlayExtra}
    >
      <View style={styles.actions}>
        <Pressable
          testID="compact-quick-action-copy-link"
          accessibilityRole="button"
          accessibilityLabel="Copy link"
          accessibilityState={{ disabled: !linkAvailable }}
          disabled={!linkAvailable}
          onPress={onCopyLink}
          style={[styles.actionRow, !linkAvailable && styles.disabled]}
        >
          <View style={styles.iconBox}>
            <Ionicons name="copy-outline" size={18} color={colors.accent} />
          </View>
          <View style={styles.actionCopy}>
            <Text style={styles.actionTitle}>Copy link</Text>
            <Text style={styles.actionSubtitle} numberOfLines={1}>
              {linkAvailable ? 'Copy shareable link for this screen' : link.reason}
            </Text>
          </View>
        </Pressable>

        <Pressable
          testID="compact-quick-action-share"
          accessibilityRole="button"
          accessibilityLabel="Share"
          accessibilityState={{ disabled: !linkAvailable }}
          disabled={!linkAvailable}
          onPress={onShareLink}
          style={[styles.actionRow, !linkAvailable && styles.disabled]}
        >
          <View style={styles.iconBox}>
            <Ionicons name="share-outline" size={18} color={colors.accent} />
          </View>
          <View style={styles.actionCopy}>
            <Text style={styles.actionTitle}>Share</Text>
            <Text style={styles.actionSubtitle} numberOfLines={1}>
              {linkAvailable ? 'Send this view via system share sheet' : link.reason}
            </Text>
          </View>
        </Pressable>

        {hasVoiceTarget ? (
          <Pressable
            testID="compact-quick-action-voice"
            accessibilityRole="button"
            accessibilityLabel="Voice"
            onPress={onVoice}
            style={styles.actionRow}
          >
            <View style={styles.iconBox}>
              <Ionicons name="mic-outline" size={18} color={colors.accent} />
            </View>
            <View style={styles.actionCopy}>
              <Text style={styles.actionTitle}>Voice</Text>
              <Text style={styles.actionSubtitle} numberOfLines={1}>
                Start voice input for this screen
              </Text>
            </View>
          </Pressable>
        ) : null}

        {copilotEnabled ? (
          <Pressable
            testID="compact-quick-action-open-copilot"
            accessibilityRole="button"
            accessibilityLabel="Open Co-Pilot"
            onPress={onOpenCopilot}
            style={styles.actionRow}
          >
            <View style={styles.iconBox}>
              <Ionicons name="sparkles-outline" size={18} color={colors.accent} />
            </View>
            <View style={styles.actionCopy}>
              <Text style={styles.actionTitle}>Open Co-Pilot</Text>
              <Text style={styles.actionSubtitle} numberOfLines={1}>
                Jump to the full-screen Co-Pilot conversation
              </Text>
            </View>
            <Ionicons name="chevron-forward" size={16} color={colors.textMuted} />
          </Pressable>
        ) : null}
      </View>

      {feedback ? (
        <View style={styles.feedbackBar}>
          <Text style={styles.feedbackText}>{feedback}</Text>
        </View>
      ) : null}
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    backgroundColor: 'rgba(4, 6, 12, 0.38)',
  },
  sheet: {
    marginHorizontal: spacing.md,
    backgroundColor: 'rgba(13, 16, 24, 0.94)',
    borderRadius: 22,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
    overflow: 'hidden',
    shadowColor: '#000',
    shadowOpacity: 0.45,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
    elevation: 14,
  },
  handle: {
    width: 34,
    height: 4,
    borderRadius: 2,
    backgroundColor: 'rgba(255, 255, 255, 0.24)',
    alignSelf: 'center',
    marginTop: 8,
    marginBottom: 4,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: 'rgba(255, 255, 255, 0.09)',
  },
  titleRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minWidth: 0,
  },
  title: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd + 1,
    fontWeight: '700',
  },
  badge: {
    maxWidth: 180,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radii.pill,
    backgroundColor: 'rgba(255, 255, 255, 0.07)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.12)',
  },
  badgeText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeXs,
    fontWeight: '600',
  },
  closeButton: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
  },
  actions: {
    padding: spacing.md,
    gap: spacing.sm,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
    borderRadius: radii.md,
    backgroundColor: 'rgba(255, 255, 255, 0.05)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.09)',
  },
  iconBox: {
    width: 34,
    height: 34,
    borderRadius: radii.sm + 2,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.accent + '1A',
  },
  actionCopy: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  actionTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '600',
  },
  actionSubtitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs + 1,
  },
  disabled: {
    opacity: 0.45,
  },
  feedbackBar: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(255, 255, 255, 0.08)',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    backgroundColor: 'rgba(18, 22, 34, 0.5)',
  },
  feedbackText: {
    color: colors.statusOk,
    fontSize: fonts.sizeXs + 1,
    fontWeight: '600',
  },
});
