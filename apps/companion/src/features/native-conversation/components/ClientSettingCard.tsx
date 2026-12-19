import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  type InteractiveCardTarget,
  type InteractiveClientSettingCard,
  operatorPrefLabel,
  operatorPrefValueLabel,
} from '@farmslot/protocol';

import { operatorPrefs, useOperatorPrefs } from '../../../lib/operator-prefs';
import { colors, fonts, radii, spacing } from '../../../lib/theme';

const PILLS = {
  proposed: 'SETTING',
  applied: 'APPLIED',
  'already-set': 'ALREADY SET',
  replaced: 'REPLACED',
} as const;

export interface ClientSettingCardProps {
  card: InteractiveClientSettingCard;
  cardKey: string;
  superseded: boolean;
  onDismiss: () => void;
  onNavigate?: (target: InteractiveCardTarget) => void;
}

/** One proposed preference next to its live value. Only the Apply and Undo buttons change it. */
export function ClientSettingCard({
  card,
  cardKey,
  superseded,
  onDismiss,
  onNavigate,
}: ClientSettingCardProps) {
  const preferences = useOperatorPrefs();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const live = operatorPrefs.cardState(cardKey, card);
  const status = superseded && live !== 'applied' ? 'replaced' : live;
  const error = actionError || operatorPrefs.syncError;

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setActionError('');
    try {
      await action();
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const button = (name: string, label: string, onPress: () => void, primary = false) => (
    <Pressable
      style={[styles.button, primary && styles.buttonPrimary, busy && styles.buttonBusy]}
      disabled={busy}
      onPress={onPress}
      accessibilityRole="button"
      testID={`companion-client-setting-${name}-${cardKey}`}
    >
      <Text style={styles.buttonText}>{label}</Text>
    </Pressable>
  );

  return (
    <View style={styles.container} testID={`companion-client-setting-${status}-${cardKey}`}>
      <View style={styles.row}>
        <Text style={[styles.pill, status === 'applied' && styles.pillApplied]}>
          {PILLS[status]}
        </Text>
        <Text style={styles.title}>{card.title}</Text>
      </View>
      {card.detail ? <Text style={styles.text}>{card.detail}</Text> : null}
      {card.reason ? <Text style={styles.text}>{card.reason}</Text> : null}
      <Text style={styles.text}>
        {operatorPrefLabel(card.setting)}: current{' '}
        <Text style={styles.value}>{operatorPrefValueLabel(preferences[card.setting])}</Text>
        {live === 'proposed' ? (
          <>
            {' → proposed '}
            <Text style={styles.value}>{operatorPrefValueLabel(card.value)}</Text>
          </>
        ) : null}
      </Text>
      <Text style={styles.text}>Applies to your Command Center.</Text>
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
      <View style={styles.row}>
        {status === 'proposed'
          ? button(
              'apply',
              'Apply',
              () => void run(() => operatorPrefs.applyCard(cardKey, card)),
              true,
            )
          : null}
        {status === 'applied'
          ? button('undo', 'Undo', () => void run(() => operatorPrefs.undoCard(cardKey)))
          : null}
        {onNavigate ? button('open', 'Show in Settings', () => onNavigate(card.openTarget)) : null}
        {status === 'proposed' ? button('dismiss', 'Dismiss', onDismiss) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginVertical: spacing.xs,
    padding: spacing.md,
    borderRadius: radii.lg,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgSurface,
    gap: spacing.sm,
  },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: spacing.xs },
  pill: {
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.accent,
    color: colors.accent,
    fontSize: 10,
    fontWeight: '700',
    overflow: 'hidden',
  },
  pillApplied: { borderColor: colors.statusOk, color: colors.statusOk },
  title: { color: colors.textPrimary, fontSize: fonts.sizeMd, fontWeight: '700', flexShrink: 1 },
  text: { color: colors.textSecondary, fontSize: fonts.sizeSm, lineHeight: 18 },
  value: { color: colors.textPrimary, fontWeight: '700' },
  error: { color: colors.statusFail, fontSize: fonts.sizeSm },
  button: {
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: spacing.md,
    borderRadius: radii.md,
    borderWidth: 1,
    borderColor: colors.bgCardHover,
    backgroundColor: colors.bgCard,
  },
  buttonPrimary: { borderColor: colors.accent },
  buttonBusy: { opacity: 0.5 },
  buttonText: { color: colors.textPrimary, fontSize: fonts.sizeSm, fontWeight: '600' },
});
