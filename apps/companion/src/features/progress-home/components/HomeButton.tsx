import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { homeStyles as styles } from '../styles/progress-home.styles';

const TONES = {
  plain: [undefined, undefined],
  primary: [styles.buttonPrimary, styles.buttonTextPrimary],
  danger: [styles.buttonDanger, styles.buttonTextDanger],
  quiet: [styles.buttonQuiet, styles.buttonTextQuiet],
} as const;

export function HomeButton({
  label,
  onPress,
  tone = 'plain',
  disabled = false,
  testID,
  accessibilityLabel,
}: {
  label: string;
  onPress: () => void;
  tone?: keyof typeof TONES;
  disabled?: boolean;
  testID?: string;
  accessibilityLabel?: string;
}) {
  const [box, text] = TONES[tone];
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      style={[styles.button, box, disabled && styles.disabled]}
      onPress={onPress}
    >
      <Text style={[styles.buttonText, text]}>{label}</Text>
    </Pressable>
  );
}

export interface Choice<T extends string> {
  value: T;
  label: string;
}

/** One pick out of a few, each a pill. */
export function ChoicePills<T extends string>({
  label,
  options,
  value,
  onChange,
  disabled = false,
  testID,
}: {
  label: string;
  options: readonly Choice<T>[];
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  testID: string;
}) {
  return (
    <>
      <Text style={styles.stageTitle}>{label}</Text>
      <View style={styles.wrap}>
        {options.map((option) => (
          <Pressable
            key={option.value}
            testID={`${testID}-${option.value || 'any'}`}
            accessibilityRole="radio"
            accessibilityLabel={`${label}: ${option.label}`}
            accessibilityState={{ checked: option.value === value, disabled }}
            disabled={disabled}
            hitSlop={6}
            style={[
              styles.pill,
              option.value === value && styles.pillSelected,
              disabled && styles.disabled,
            ]}
            onPress={() => onChange(option.value)}
          >
            <Text style={styles.pillText}>{option.label}</Text>
          </Pressable>
        ))}
      </View>
    </>
  );
}
