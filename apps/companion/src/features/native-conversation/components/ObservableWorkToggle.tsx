import { StyleSheet, Switch, Text, View } from 'react-native';

import { colors, fonts, spacing } from '../../../lib/theme';

/** New Chat's opt-in: the chat gets the short Observable Work rule and reports its steps. */
export function ObservableWorkToggle({
  value,
  disabled,
  onChange,
}: {
  value: boolean;
  disabled: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <View style={styles.row}>
      <View style={styles.text}>
        <Text style={styles.label}>Observable work</Text>
        <Text style={styles.hint}>Show a live step checklist in the chat header</Text>
      </View>
      <Switch
        testID="companion-native-observable-work"
        accessibilityLabel="Observable work"
        value={value}
        disabled={disabled}
        trackColor={{ false: colors.bgCardHover, true: colors.accent + '66' }}
        thumbColor={value ? colors.accent : colors.textMuted}
        onValueChange={onChange}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  row: { alignItems: 'center', flexDirection: 'row', gap: spacing.md },
  text: { flex: 1 },
  label: { color: colors.textPrimary, fontSize: fonts.sizeSm, fontWeight: '700' },
  hint: { color: colors.textMuted, fontSize: fonts.sizeXs },
});
