import { Ionicons } from '@expo/vector-icons';
import React, { useCallback } from 'react';
import {
  Pressable,
  type StyleProp,
  StyleSheet,
  TextInput,
  View,
  type ViewStyle,
} from 'react-native';

import { triggerSelectionHaptic } from '../lib/haptics';
import { colors, fonts, radii, spacing } from '../lib/theme';

import type { CollapsibleSearchBinding } from './use-collapsible-header-scroll';

export interface InlineSearchInputProps {
  value: string;
  onChangeText: (value: string) => void;
  placeholder: string;
  testID: string;
  style?: StyleProp<ViewStyle>;
  /** Locks a collapsible sub-bar open while focused and lets the header search icon focus it. */
  search?: CollapsibleSearchBinding;
}

export function InlineSearchInput({
  value,
  onChangeText,
  placeholder,
  testID,
  style,
  search,
}: InlineSearchInputProps) {
  const handleClear = useCallback(() => {
    triggerSelectionHaptic();
    onChangeText('');
  }, [onChangeText]);

  return (
    <View style={[styles.row, style]}>
      <Ionicons name="search-outline" size={15} color={colors.textMuted} />
      <TextInput
        ref={search?.inputRef}
        testID={testID}
        accessibilityLabel={placeholder}
        style={styles.input}
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        placeholderTextColor={colors.textMuted}
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        clearButtonMode="never"
        onFocus={search?.onFocus}
        onBlur={search?.onBlur}
      />
      {value.length > 0 ? (
        <Pressable
          testID={`${testID}-clear`}
          accessibilityRole="button"
          accessibilityLabel="Clear search"
          hitSlop={8}
          onPress={handleClear}
        >
          <Ionicons name="close-circle" size={16} color={colors.textMuted} />
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: {
    alignItems: 'center',
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 36,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  input: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: fonts.sizeSm,
    minWidth: 0,
    paddingVertical: 0,
  },
});
