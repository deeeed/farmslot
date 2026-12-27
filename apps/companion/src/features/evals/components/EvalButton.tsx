import React from 'react';
import { Pressable, Text } from 'react-native';

import { evalsStyles as styles } from '../styles/evals.styles';

export function EvalButton({
  label,
  onPress,
  testID,
  primary = false,
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  testID?: string;
  primary?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      style={[styles.button, primary && styles.buttonPrimary, disabled && styles.buttonDisabled]}
      onPress={onPress}
    >
      <Text style={[styles.buttonText, primary && styles.buttonTextPrimary]}>{label}</Text>
    </Pressable>
  );
}
