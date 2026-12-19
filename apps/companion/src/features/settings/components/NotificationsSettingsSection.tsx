import { Ionicons } from '@expo/vector-icons';
import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Switch, Text, View } from 'react-native';

import {
  isNotificationSnoozed,
  NOTIFICATION_CATEGORY_DEFINITIONS,
  NOTIFICATION_SNOOZE_PRESETS,
  type NotificationCategory,
} from '@farmslot/protocol';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import { triggerSelectionHaptic } from '../../../lib/haptics';
import { sendTestNotification } from '../../../lib/notifications';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { useAttentionPrefsStore } from '../../../store/attention-prefs';
import { SettingsRowGroup } from '../SettingsRowGroup';
import { SettingsSpotlightAnchor } from '../SettingsSpotlight';

function iconForCategory(
  category: NotificationCategory,
): React.ComponentProps<typeof Ionicons>['name'] {
  switch (category) {
    case 'decisions':
      return 'hand-left-outline';
    case 'copilot':
      return 'sparkles-outline';
    case 'watched':
      return 'bookmark-outline';
    case 'runCompleted':
      return 'checkmark-circle-outline';
    case 'runFailed':
      return 'alert-circle-outline';
    case 'violations':
      return 'warning-outline';
  }
}

function formatSnoozeUntil(untilMs: number): string {
  if (!Number.isFinite(untilMs)) return '';
  return new Date(untilMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function WatchlistOnlyRow({ enabled }: { enabled: boolean }) {
  const watchlistOnly = useAttentionPrefsStore((s) => s.watchlistOnly);
  const setWatchlistOnly = useAttentionPrefsStore((s) => s.setWatchlistOnly);
  return (
    <SettingsSpotlightAnchor
      anchor="notifications.watchlistOnly"
      testID="companion-notif-row-watchlistOnly"
      style={[styles.row, styles.rowBorder, !enabled && styles.rowDisabled]}
    >
      <View style={[styles.iconBadge, { backgroundColor: colors.accent + '1A' }]}>
        <Ionicons name="eye-outline" size={16} color={colors.accent} />
      </View>
      <View style={styles.copy}>
        <Text style={styles.rowTitle}>Watchlist only</Text>
        <Text style={styles.rowSubtitle} numberOfLines={2}>
          Only alert for watched runs & sessions. Decisions and Co-Pilot replies still alert.
        </Text>
      </View>
      <Switch
        testID="companion-notif-watchlistOnly"
        accessibilityLabel="Watchlist only"
        value={watchlistOnly}
        disabled={!enabled}
        trackColor={{ false: colors.bgInput, true: colors.accent + '99' }}
        thumbColor={watchlistOnly ? colors.accent : colors.textSecondary}
        onValueChange={(next) => {
          triggerSelectionHaptic();
          setWatchlistOnly(next);
        }}
      />
    </SettingsSpotlightAnchor>
  );
}

export function NotificationsSettingsSection() {
  const enabled = useAttentionPrefsStore((s) => s.enabled);
  const sound = useAttentionPrefsStore((s) => s.sound);
  const haptics = useAttentionPrefsStore((s) => s.haptics);
  const snoozedUntilMs = useAttentionPrefsStore((s) => s.snoozedUntilMs);
  const categories = useAttentionPrefsStore((s) => s.categories);
  const storageError = useAttentionPrefsStore((s) => s.storageError);

  const setEnabled = useAttentionPrefsStore((s) => s.setEnabled);
  const setSound = useAttentionPrefsStore((s) => s.setSound);
  const setHaptics = useAttentionPrefsStore((s) => s.setHaptics);
  const setCategory = useAttentionPrefsStore((s) => s.setCategory);
  const snooze = useAttentionPrefsStore((s) => s.snooze);
  const clearSnooze = useAttentionPrefsStore((s) => s.clearSnooze);

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [testing, setTesting] = useState(false);
  const [testFeedback, setTestFeedback] = useState<string | null>(null);

  const snoozed = isNotificationSnoozed({ snoozedUntilMs }, nowMs);

  useEffect(() => {
    if (!snoozed || snoozedUntilMs === null) return;
    const remainingMs = Math.max(500, Math.min(snoozedUntilMs - Date.now() + 250, 60_000));
    const timer = setTimeout(() => setNowMs(Date.now()), remainingMs);
    return () => clearTimeout(timer);
  }, [snoozed, snoozedUntilMs, nowMs]);

  const handleSendTest = async () => {
    if (testing) return;
    setTesting(true);
    setTestFeedback(null);
    try {
      const result = await sendTestNotification();
      setTestFeedback(
        result.delivered
          ? 'Test notification sent.'
          : `Notification permission is ${result.permissionStatus}. Enable notifications in device Settings.`,
      );
    } catch (error: unknown) {
      setTestFeedback(error instanceof Error ? error.message : String(error));
    } finally {
      setTesting(false);
    }
  };

  return (
    <SettingsRowGroup
      title="Notifications"
      anchor="notifications"
      footer={
        storageError ??
        'Route decisions, Co-Pilot replies, watched sessions, and run outcomes on this device.'
      }
    >
      {/* Master & delivery chips */}
      <SettingsSpotlightAnchor
        anchor="notifications.enabled"
        style={[styles.block, styles.rowBorder]}
      >
        <View style={styles.blockHeader}>
          <View style={[styles.iconBadge, { backgroundColor: colors.statusWarn + '1A' }]}>
            <Ionicons name="notifications-outline" size={16} color={colors.statusWarn} />
          </View>
          <View style={styles.copy}>
            <Text style={styles.rowTitle}>Alert delivery</Text>
            <Text style={styles.rowSubtitle}>Master switch, sound, and haptic feedback</Text>
          </View>
        </View>
        <View style={styles.chipRow}>
          {[
            { id: 'enabled', label: 'Enabled', active: enabled, toggle: setEnabled },
            { id: 'sound', label: 'Sound', active: sound, toggle: setSound },
            { id: 'haptics', label: 'Haptics', active: haptics, toggle: setHaptics },
          ].map((item) => {
            const disabled = item.id !== 'enabled' && !enabled;
            return (
              <Pressable
                key={item.id}
                testID={`companion-notif-chip-${item.id}`}
                style={[
                  styles.chip,
                  item.active && styles.chipActive,
                  disabled && styles.rowDisabled,
                ]}
                disabled={disabled}
                onPress={() => {
                  triggerSelectionHaptic();
                  item.toggle(!item.active);
                }}
                accessibilityRole="switch"
                accessibilityState={{ checked: item.active, disabled }}
              >
                <Text style={[styles.chipText, item.active && styles.chipTextActive]}>
                  {item.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </SettingsSpotlightAnchor>

      <WatchlistOnlyRow enabled={enabled} />

      {/* Snooze pills */}
      <View style={[styles.block, styles.rowBorder]} testID="companion-notif-snooze">
        <View style={styles.blockHeader}>
          <View style={[styles.iconBadge, { backgroundColor: colors.statusWarn + '1A' }]}>
            <Ionicons name="moon-outline" size={16} color={colors.statusWarn} />
          </View>
          <View style={styles.copy}>
            <Text style={styles.rowTitle}>Snooze / Do Not Disturb</Text>
            <Text style={styles.rowSubtitle}>
              {snoozed && snoozedUntilMs !== null
                ? `Snoozed until ${formatSnoozeUntil(snoozedUntilMs)}`
                : 'Temporarily pause all notifications on this device'}
            </Text>
          </View>
        </View>
        <View style={styles.chipRow}>
          {NOTIFICATION_SNOOZE_PRESETS.map((preset) => (
            <Pressable
              key={preset.id}
              testID={`companion-notif-snooze-${preset.id}`}
              style={styles.chip}
              onPress={() => {
                triggerSelectionHaptic();
                const now = Date.now();
                snooze(preset.durationMs, now);
                setNowMs(now);
              }}
              accessibilityRole="button"
              accessibilityLabel={`Snooze for ${preset.label}`}
            >
              <Text style={styles.chipText}>{preset.label}</Text>
            </Pressable>
          ))}
          {snoozed ? (
            <Pressable
              testID="companion-notif-resume"
              style={[styles.chip, styles.resumeChip]}
              onPress={() => {
                triggerSelectionHaptic();
                clearSnooze();
                setNowMs(Date.now());
              }}
              accessibilityRole="button"
              accessibilityLabel="Resume notifications"
            >
              <Text style={[styles.chipText, styles.resumeChipText]}>Resume</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Per-category switches */}
      {NOTIFICATION_CATEGORY_DEFINITIONS.map((def) => {
        const active = categories[def.id];
        const disabled = !enabled;
        return (
          <View
            key={def.id}
            testID={`companion-notif-category-row-${def.id}`}
            style={[styles.row, styles.rowBorder, disabled && styles.rowDisabled]}
          >
            <View style={[styles.iconBadge, { backgroundColor: colors.accent + '1A' }]}>
              <Ionicons name={iconForCategory(def.id)} size={16} color={colors.accent} />
            </View>
            <View style={styles.copy}>
              <Text style={styles.rowTitle}>{def.label}</Text>
              <Text style={styles.rowSubtitle} numberOfLines={2}>
                {def.description}
              </Text>
            </View>
            <Switch
              testID={`companion-notif-category-${def.id}`}
              accessibilityLabel={def.label}
              value={active}
              disabled={disabled}
              trackColor={{ false: colors.bgInput, true: colors.accent + '99' }}
              thumbColor={active ? colors.accent : colors.textSecondary}
              onValueChange={(next) => {
                triggerSelectionHaptic();
                setCategory(def.id, next);
              }}
            />
          </View>
        );
      })}

      {/* Test alert button */}
      <View style={styles.testBlock}>
        <ScalePressable
          testID="companion-notif-test-button"
          accessibilityRole="button"
          accessibilityLabel="Send test alert"
          haptic="selection"
          scaleTo={0.985}
          disabled={testing}
          onPress={() => void handleSendTest()}
          style={[styles.testRow, testing && styles.rowDisabled]}
        >
          <Ionicons name="paper-plane-outline" size={16} color={colors.accent} />
          <Text style={styles.testText}>{testing ? 'Sending test alert…' : 'Send test alert'}</Text>
        </ScalePressable>
        {testFeedback ? (
          <Text testID="companion-notif-test-feedback" style={styles.feedbackText}>
            {testFeedback}
          </Text>
        ) : null}
      </View>
    </SettingsRowGroup>
  );
}

const styles = StyleSheet.create({
  block: {
    gap: spacing.sm + 2,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  blockHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
  },
  row: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    minHeight: 58,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  rowBorder: {
    borderBottomColor: colors.borderSubtle,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  rowDisabled: {
    opacity: 0.48,
  },
  iconBadge: {
    alignItems: 'center',
    borderRadius: radii.sm + 2,
    flexShrink: 0,
    height: 30,
    justifyContent: 'center',
    width: 30,
  },
  copy: {
    flex: 1,
    gap: 2,
    minWidth: 0,
  },
  rowTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '600',
  },
  rowSubtitle: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs + 1,
    lineHeight: 15,
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  chip: {
    backgroundColor: colors.bgInput,
    borderColor: colors.borderSubtle,
    borderRadius: radii.pill,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  chipActive: {
    backgroundColor: colors.accent + '22',
    borderColor: colors.accent,
  },
  chipText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  chipTextActive: {
    color: colors.accent,
  },
  resumeChip: {
    backgroundColor: colors.statusWarn + '20',
    borderColor: colors.statusWarn,
  },
  resumeChipText: {
    color: colors.statusWarn,
  },
  testBlock: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
  },
  testRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'center',
    minHeight: 44,
    paddingVertical: spacing.sm,
  },
  testText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  feedbackText: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs + 1,
    paddingBottom: spacing.sm,
    textAlign: 'center',
  },
});
