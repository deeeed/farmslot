import { Ionicons } from '@expo/vector-icons';
import { terminalSurfaceAvailable } from '@t3tools/mobile-terminal-native';
import React from 'react';
import { StyleSheet, Switch, Text, View } from 'react-native';

import {
  type FeatureFlagId,
  isFeatureFlagBlockedByDependency,
  listFeatureFlagsForSurface,
} from '@farmslot/protocol';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import { triggerSelectionHaptic } from '../../../lib/haptics';
import { colors, fonts, radii, spacing } from '../../../lib/theme';
import { useFeatureFlagsStore } from '../../../store/feature-flags';
import { hasLocalFeatureFlagOverrides } from '../../../store/feature-flags-model';
import { useTerminalPrefsStore } from '../../../store/terminal-prefs';
import { SettingsRowGroup } from '../SettingsRowGroup';

const COMPANION_FLAGS = listFeatureFlagsForSurface('companion');

function iconForFeatureFlag(id: FeatureFlagId): React.ComponentProps<typeof Ionicons>['name'] {
  switch (id) {
    case 'copilot':
      return 'sparkles-outline';
    case 'copilotOverlay':
      return 'chatbubbles-outline';
    case 'drops':
      return 'albums-outline';
    case 'devices':
      return 'phone-portrait-outline';
    case 'alphaFeatures':
      return 'flask-outline';
  }
}

export function FeaturesSettingsSection() {
  const flags = useFeatureFlagsStore((s) => s.flags);
  const localOverrides = useFeatureFlagsStore((s) => s.localOverrides);
  const storageError = useFeatureFlagsStore((s) => s.storageError);
  const setFlag = useFeatureFlagsStore((s) => s.setFlag);
  const resetFlags = useFeatureFlagsStore((s) => s.resetFlags);

  const nativeTerminal = useTerminalPrefsStore((s) => s.nativeTerminal);
  const setNativeTerminal = useTerminalPrefsStore((s) => s.setNativeTerminal);

  const canReset = hasLocalFeatureFlagOverrides(localOverrides) || nativeTerminal;

  return (
    <SettingsRowGroup
      title="Features"
      anchor="features"
      footer={
        storageError ??
        'Turn optional Companion features on or off immediately without restarting the app.'
      }
    >
      {COMPANION_FLAGS.map((def) => {
        const blocker = isFeatureFlagBlockedByDependency(flags, def.id);
        const enabled = flags[def.id];
        const disabled = Boolean(blocker);
        return (
          <View
            key={def.id}
            testID={`companion-feature-flag-row-${def.id}`}
            style={[styles.row, styles.rowBorder, disabled && styles.rowDisabled]}
          >
            <View style={[styles.iconBadge, { backgroundColor: colors.accent + '1A' }]}>
              <Ionicons name={iconForFeatureFlag(def.id)} size={16} color={colors.accent} />
            </View>
            <View style={styles.copy}>
              <Text style={styles.rowTitle}>{def.label}</Text>
              <Text
                style={[styles.rowSubtitle, blocker ? styles.dependencyHint : null]}
                numberOfLines={2}
              >
                {blocker ? `Requires ${blocker.label}` : def.description}
              </Text>
            </View>
            <Switch
              testID={`companion-feature-flag-${def.id}`}
              accessibilityLabel={def.label}
              value={enabled}
              disabled={disabled}
              trackColor={{ false: colors.bgInput, true: colors.accent + '99' }}
              thumbColor={enabled ? colors.accent : colors.textSecondary}
              onValueChange={(nextValue) => {
                triggerSelectionHaptic();
                setFlag(def.id, nextValue);
              }}
            />
          </View>
        );
      })}

      {/* Kept on this phone, not in the shared flags: it depends on what this build contains. */}
      <View
        testID="companion-feature-flag-row-nativeTerminal"
        style={[styles.row, styles.rowBorder]}
      >
        <View style={[styles.iconBadge, { backgroundColor: colors.accent + '1A' }]}>
          <Ionicons name="terminal-outline" size={16} color={colors.accent} />
        </View>
        <View style={styles.copy}>
          <Text style={styles.rowTitle}>Native terminal (experimental)</Text>
          <Text style={styles.rowSubtitle}>
            {nativeTerminal && !terminalSurfaceAvailable()
              ? 'This build does not include it, so terminals stay on the web view.'
              : 'Draws live terminals without a web view. Requires a native build that includes it.'}
          </Text>
        </View>
        <Switch
          testID="companion-feature-flag-nativeTerminal"
          accessibilityLabel="Native terminal (experimental)"
          value={nativeTerminal}
          trackColor={{ false: colors.bgInput, true: colors.accent + '99' }}
          thumbColor={nativeTerminal ? colors.accent : colors.textSecondary}
          onValueChange={(nextValue) => {
            triggerSelectionHaptic();
            setNativeTerminal(nextValue);
          }}
        />
      </View>

      <ScalePressable
        testID="companion-feature-flags-reset"
        accessibilityRole="button"
        accessibilityLabel="Reset to defaults"
        accessibilityState={{ disabled: !canReset }}
        haptic="selection"
        scaleTo={0.985}
        disabled={!canReset}
        onPress={() => {
          resetFlags();
          setNativeTerminal(false);
        }}
        style={[styles.resetRow, !canReset && styles.rowDisabled]}
      >
        <Ionicons name="refresh-outline" size={16} color={colors.accent} />
        <Text style={styles.resetText}>Reset to defaults</Text>
      </ScalePressable>
    </SettingsRowGroup>
  );
}

const styles = StyleSheet.create({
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
  dependencyHint: {
    color: colors.statusWarn,
    fontWeight: '600',
  },
  resetRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    justifyContent: 'center',
    minHeight: 46,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 2,
  },
  resetText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
});
