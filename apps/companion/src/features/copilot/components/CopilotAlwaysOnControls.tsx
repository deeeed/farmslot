import { Pressable, Switch, Text, View } from 'react-native';

import type { CopilotUnavailablePolicy } from '@farmslot/protocol';

import {
  type CopilotAlwaysOnViewState,
  type CopilotAutostartSafetyTier,
  LOCAL_SPARKS_DEEPSEEK_PRESET,
} from '../../../lib/copilot-always-on';
import { colors } from '../../../lib/theme';
import type { CopilotLiveStatusPill } from '../copilot-status';
import { copilotStyles as styles } from '../styles/copilot.styles';

export function CopilotStatusPillBadge({
  pill,
  embedded = false,
}: {
  pill: CopilotLiveStatusPill;
  embedded?: boolean;
}) {
  const isError = pill.tone === 'error';
  return (
    <View
      testID="companion-copilot-status-pill"
      style={[
        styles.statusPill,
        embedded && styles.statusPillEmbedded,
        isError ? styles.statusPillError : styles.statusPillWarn,
      ]}
    >
      <Text
        numberOfLines={2}
        style={[
          styles.statusPillText,
          isError ? styles.statusPillTextError : styles.statusPillTextWarn,
        ]}
      >
        {pill.text}
      </Text>
    </View>
  );
}

export function CopilotAlwaysOnControls({
  state,
  disabled,
  saving,
  error,
  embedded = false,
  onToggleAutostart,
  onApplyLocalSparksPreset,
  onSelectSafetyTier,
  onSelectUnavailablePolicy,
}: {
  state: CopilotAlwaysOnViewState;
  disabled: boolean;
  saving: boolean;
  error: string;
  embedded?: boolean;
  onToggleAutostart: (enabled: boolean) => void;
  onApplyLocalSparksPreset: () => void;
  onSelectSafetyTier: (tier: CopilotAutostartSafetyTier) => void;
  onSelectUnavailablePolicy: (policy: CopilotUnavailablePolicy) => void;
}) {
  const controlsDisabled = disabled || saving;
  const presetDisabled = controlsDisabled || state.presetLocked;
  return (
    <View
      testID="companion-copilot-always-on"
      style={[styles.alwaysOnCard, embedded && styles.alwaysOnCardEmbedded]}
    >
      <View style={styles.alwaysOnHeader}>
        <View style={{ flex: 1 }}>
          <Text style={styles.alwaysOnLabel}>Always-On</Text>
          <Text style={styles.alwaysOnHint}>Start Co-Pilot automatically with the gateway</Text>
        </View>
        <Switch
          testID="companion-copilot-autostart-switch"
          accessibilityLabel="Always-On Co-Pilot"
          value={state.autostart}
          disabled={controlsDisabled}
          trackColor={{ false: colors.bgCardHover, true: colors.accent + '66' }}
          thumbColor={state.autostart ? colors.accent : colors.textMuted}
          onValueChange={onToggleAutostart}
        />
      </View>

      <View style={styles.fieldGroup}>
        <Text style={styles.alwaysOnSectionLabel}>Quick Preset</Text>
        <View style={styles.choiceRow}>
          <Pressable
            testID="companion-copilot-preset-sparks"
            accessibilityRole="button"
            disabled={presetDisabled}
            style={[
              styles.pill,
              state.localSparksActive && styles.pillActive,
              presetDisabled && styles.pillDisabled,
            ]}
            onPress={onApplyLocalSparksPreset}
          >
            <Text style={[styles.pillText, state.localSparksActive && styles.pillTextActive]}>
              {LOCAL_SPARKS_DEEPSEEK_PRESET.label}
            </Text>
          </Pressable>
        </View>
        {state.presetLocked ? (
          <Text style={styles.alwaysOnHint}>
            Stop the active Co-Pilot session to switch runner/model.
          </Text>
        ) : null}
      </View>

      <View style={styles.fieldGroup}>
        <Text style={styles.alwaysOnSectionLabel}>Autostart Tier</Text>
        <View style={styles.choiceRow}>
          {(['dangerous', 'sandboxed'] as const).map((tier) => {
            const active = state.safetyTier === tier;
            return (
              <Pressable
                key={tier}
                testID={`companion-copilot-tier-${tier}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                disabled={controlsDisabled}
                style={[
                  styles.pill,
                  active && styles.pillActive,
                  controlsDisabled && styles.pillDisabled,
                ]}
                onPress={() => onSelectSafetyTier(tier)}
              >
                <Text style={[styles.pillText, active && styles.pillTextActive]}>
                  {tier === 'dangerous' ? 'Dangerous' : 'Sandboxed'}
                </Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={styles.alwaysOnHint}>
          Used for unattended gateway autostart only; manual starts choose separately.
        </Text>
      </View>

      <View style={styles.fieldGroup}>
        <Text style={styles.alwaysOnSectionLabel}>If Provider Offline</Text>
        <View style={styles.choiceRow}>
          {(['skip', 'fallback'] as const).map((policy) => {
            const active = state.unavailablePolicy === policy;
            return (
              <Pressable
                key={policy}
                testID={`companion-copilot-policy-${policy}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                disabled={controlsDisabled}
                style={[
                  styles.pill,
                  active && styles.pillActive,
                  controlsDisabled && styles.pillDisabled,
                ]}
                onPress={() => onSelectUnavailablePolicy(policy)}
              >
                <Text style={[styles.pillText, active && styles.pillTextActive]}>
                  {policy === 'skip' ? 'Skip' : 'Fallback'}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {state.unavailablePolicy === 'fallback' ? (
          <Text style={styles.fallbackMeta}>
            Fallback target: {state.fallbackTarget.runner}/{state.fallbackTarget.model}
          </Text>
        ) : null}
      </View>

      {saving ? <Text style={styles.alwaysOnHint}>Saving Co-Pilot settings…</Text> : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}
