import { memo, useCallback, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  formatNativeQueuedAttachmentCount,
  formatNativeQueuedTruncatedNotice,
  NATIVE_QUEUED_LEGACY_HINT,
  type NativeQueuedFollowUp,
  summarizeNativeQueuedFollowUp,
} from '@farmslot/protocol/native-session-models/queued-followups';

import { colors, fonts, radii, spacing } from '../../../lib/theme';

export interface NativeQueuedFollowUpsStripProps {
  items: readonly NativeQueuedFollowUp[];
  disabled: boolean;
  /** Hide local items already rendered by `NativePendingMessageCard` in the transcript. */
  hideLocalPending?: boolean;
  onSteer?: (item: NativeQueuedFollowUp) => void;
  onCancel: (item: NativeQueuedFollowUp) => void;
}

export function toggleQueuedFollowUpExpanded(
  current: Readonly<Record<string, boolean>>,
  commandId: string,
): Readonly<Record<string, boolean>> {
  return { ...current, [commandId]: !current[commandId] };
}

export function QueuedFollowUpRow({
  item,
  expanded,
  disabled,
  onToggle,
  onSteer,
  onCancel,
}: {
  item: NativeQueuedFollowUp;
  expanded: boolean;
  disabled: boolean;
  onToggle: (commandId: string) => void;
  onSteer?: (item: NativeQueuedFollowUp) => void;
  onCancel: (item: NativeQueuedFollowUp) => void;
}) {
  const preview = summarizeNativeQueuedFollowUp(item);
  const attachmentPill = formatNativeQueuedAttachmentCount(item.attachmentCount);
  const hasFullText = Boolean(item.text?.trim());
  const isLegacyFallback = !hasFullText && !item.isLocal && item.attachmentCount === 0;

  return (
    <View testID="companion-native-queued-item" style={styles.card}>
      {hasFullText ? (
        <Pressable
          testID="companion-native-queued-toggle"
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          accessibilityLabel="Toggle queued prompt preview"
          style={styles.headerRow}
          onPress={() => onToggle(item.commandId)}
        >
          <View style={styles.badge}>
            <Text style={styles.badgeText}>QUEUED</Text>
          </View>
          {!item.isLocal ? (
            <View testID="companion-native-queued-origin" style={styles.originChip}>
              <Text style={styles.originChipText}>Other client</Text>
            </View>
          ) : null}
          <Text numberOfLines={1} style={styles.preview}>
            {preview}
          </Text>
          {attachmentPill ? (
            <View testID="companion-native-queued-attachments" style={styles.attachmentChip}>
              <Text style={styles.attachmentChipText}>{attachmentPill}</Text>
            </View>
          ) : null}
          <Text style={styles.chevron}>{expanded ? '▾' : '▸'}</Text>
        </Pressable>
      ) : (
        <View style={styles.headerRow}>
          <View style={styles.badge}>
            <Text style={styles.badgeText}>QUEUED</Text>
          </View>
          {!item.isLocal && item.attachmentCount > 0 ? (
            <View testID="companion-native-queued-origin" style={styles.originChip}>
              <Text style={styles.originChipText}>Other client</Text>
            </View>
          ) : null}
          <Text numberOfLines={1} style={styles.preview}>
            {preview}
          </Text>
        </View>
      )}
      {hasFullText && expanded ? (
        <View testID="companion-native-queued-full-text" style={styles.body}>
          <Text selectable style={styles.fullText}>
            {item.text}
          </Text>
          {item.textTruncated ? (
            <Text testID="companion-native-queued-truncated" style={styles.mutedText}>
              {formatNativeQueuedTruncatedNotice()}
            </Text>
          ) : null}
        </View>
      ) : null}
      {isLegacyFallback ? (
        <Text testID="companion-native-queued-legacy-hint" style={styles.legacyHint}>
          {NATIVE_QUEUED_LEGACY_HINT}
        </Text>
      ) : null}
      <View style={styles.footerRow}>
        <Text style={styles.metaText}>{item.deliveryLabel}</Text>
        <View style={styles.actionsRow}>
          {item.steerable && onSteer ? (
            <Pressable
              testID="companion-native-queued-strip-steer"
              accessibilityRole="button"
              accessibilityLabel="Steer"
              accessibilityHint="Interrupts the current turn and sends this message"
              accessibilityState={{ disabled }}
              disabled={disabled}
              style={[styles.steerButton, disabled && styles.disabled]}
              onPress={() => onSteer(item)}
            >
              <Text style={styles.steerButtonText}>Steer</Text>
            </Pressable>
          ) : null}
          {item.cancelable ? (
            <Pressable
              testID="companion-native-queued-strip-cancel"
              accessibilityRole="button"
              accessibilityLabel={item.editable ? 'Edit' : 'Cancel'}
              accessibilityState={{ disabled }}
              disabled={disabled}
              style={[styles.cancelButton, disabled && styles.disabled]}
              onPress={() => onCancel(item)}
            >
              <Text style={styles.cancelButtonText}>{item.editable ? 'Edit' : 'Cancel'}</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    </View>
  );
}

/**
 * Compact composer strip listing host-confirmed queued follow-up messages (including prompts
 * queued from other clients) with tap-to-expand full prompt inspection before Steer or Cancel.
 */
export const NativeQueuedFollowUpsStrip = memo(function NativeQueuedFollowUpsStrip({
  items,
  disabled,
  hideLocalPending = false,
  onSteer,
  onCancel,
}: NativeQueuedFollowUpsStripProps) {
  const [expandedById, setExpandedById] = useState<Readonly<Record<string, boolean>>>({});

  const handleToggle = useCallback((commandId: string) => {
    setExpandedById((current) => toggleQueuedFollowUpExpanded(current, commandId));
  }, []);

  const visibleItems = hideLocalPending ? items.filter((item) => !item.isLocal) : items;
  if (!visibleItems.length) return null;

  return (
    <View testID="companion-native-queued-strip" style={styles.strip}>
      {visibleItems.map((item) => (
        <QueuedFollowUpRow
          key={item.commandId}
          item={item}
          expanded={Boolean(expandedById[item.commandId])}
          disabled={disabled}
          onToggle={handleToggle}
          onSteer={onSteer}
          onCancel={onCancel}
        />
      ))}
    </View>
  );
});

const styles = StyleSheet.create({
  strip: { gap: spacing.xs },
  card: {
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.accent + '66',
    backgroundColor: colors.accent + '18',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    gap: spacing.xs,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
  },
  badge: {
    borderRadius: radii.pill,
    backgroundColor: colors.accent + '36',
    paddingHorizontal: spacing.xs + 2,
    paddingVertical: 1,
    flexShrink: 0,
  },
  badgeText: {
    color: colors.accent,
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.4,
  },
  originChip: {
    borderRadius: radii.pill,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    paddingHorizontal: spacing.xs + 2,
    paddingVertical: 1,
    flexShrink: 0,
  },
  originChipText: {
    color: colors.textMuted,
    fontSize: 10,
    fontWeight: '600',
  },
  attachmentChip: {
    borderRadius: radii.pill,
    backgroundColor: colors.bgCardHover,
    paddingHorizontal: spacing.xs + 2,
    paddingVertical: 1,
    flexShrink: 0,
  },
  attachmentChipText: {
    color: colors.textSecondary,
    fontSize: 10,
    fontWeight: '600',
  },
  preview: {
    flex: 1,
    minWidth: 0,
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    fontWeight: '500',
  },
  chevron: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    flexShrink: 0,
  },
  body: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.accent + '44',
    paddingTop: spacing.xs + 2,
    gap: spacing.xs,
  },
  fullText: {
    color: colors.textPrimary,
    fontSize: fonts.sizeXs,
    lineHeight: 18,
  },
  legacyHint: {
    color: colors.textMuted,
    fontSize: 11,
    lineHeight: 15,
  },
  mutedText: {
    color: colors.textMuted,
    fontSize: 11,
  },
  footerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  metaText: {
    flex: 1,
    color: colors.textMuted,
    fontSize: 11,
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs + 2,
  },
  steerButton: {
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.accent + '88',
    backgroundColor: colors.accent + '2e',
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
  },
  steerButtonText: {
    color: colors.accent,
    fontSize: 11,
    fontWeight: '700',
  },
  cancelButton: {
    borderRadius: radii.sm,
    borderWidth: 1,
    borderColor: colors.borderStrong,
    backgroundColor: colors.bgCard,
    paddingHorizontal: spacing.sm,
    paddingVertical: 3,
  },
  cancelButtonText: {
    color: colors.textSecondary,
    fontSize: 11,
    fontWeight: '600',
  },
  disabled: { opacity: 0.45 },
});
