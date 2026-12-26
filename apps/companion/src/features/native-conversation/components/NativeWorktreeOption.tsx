import { StyleSheet, Switch, Text, TextInput, View } from 'react-native';

import type { NativeSessionWorktree } from '@farmslot/protocol';

import { colors, fonts, spacing } from '../../../lib/theme';
import { nativeStyles } from '../styles/native-conversation.styles';

const FIELDS = [
  { key: 'base', label: 'Start from', placeholder: 'Current commit' },
  { key: 'branch', label: 'New branch', placeholder: 'Named for you' },
] as const;

/** Starts the chat in a new Git worktree of the chosen workspace, on its own branch. */
export function NativeWorktreeOption({
  value,
  disabled,
  onChange,
}: {
  value: NativeSessionWorktree | undefined;
  disabled: boolean;
  onChange: (value: NativeSessionWorktree | undefined) => void;
}) {
  return (
    <View style={styles.group}>
      <View style={styles.row}>
        <View style={styles.text}>
          <Text style={styles.label}>New worktree</Text>
          <Text style={styles.hint}>
            Work in a separate copy of the repository, on its own branch
          </Text>
        </View>
        <Switch
          testID="companion-native-worktree"
          accessibilityLabel="New worktree"
          value={Boolean(value)}
          disabled={disabled}
          trackColor={{ false: colors.bgCardHover, true: colors.accent + '66' }}
          thumbColor={value ? colors.accent : colors.textMuted}
          onValueChange={(on) => onChange(on ? {} : undefined)}
        />
      </View>
      {value
        ? FIELDS.map(({ key, label, placeholder }) => (
            <View key={key}>
              <Text style={styles.hint}>{label}</Text>
              <TextInput
                testID={`companion-native-worktree-${key}`}
                accessibilityLabel={label}
                style={nativeStyles.input}
                value={value[key] ?? ''}
                placeholder={placeholder}
                placeholderTextColor={colors.textMuted}
                editable={!disabled}
                autoCapitalize="none"
                autoCorrect={false}
                onChangeText={(text) => {
                  const { [key]: _replaced, ...rest } = value;
                  onChange(text.trim() ? { ...rest, [key]: text.trim() } : rest);
                }}
              />
            </View>
          ))
        : null}
    </View>
  );
}

const styles = StyleSheet.create({
  group: { gap: spacing.sm },
  row: { alignItems: 'center', flexDirection: 'row', gap: spacing.md },
  text: { flex: 1 },
  label: { color: colors.textPrimary, fontSize: fonts.sizeSm, fontWeight: '700' },
  hint: { color: colors.textMuted, fontSize: fonts.sizeXs },
});
