import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { decisionWorkspaceStyles as styles } from '../styles/decision-workspace.styles';

export const DecisionCockpitTile = React.memo(function DecisionCockpitTile({
  label,
  value,
  onPress,
  disabled,
  hint,
}: {
  label: string;
  value: string;
  onPress: () => void;
  disabled?: boolean;
  hint?: string;
}) {
  return (
    <Pressable
      style={[styles.workspaceCockpitTile, disabled && styles.workspaceCockpitDisabled]}
      onPress={onPress}
      disabled={disabled}
    >
      <Text style={styles.workspaceCockpitTileLabel}>{label}</Text>
      <Text style={styles.workspaceCockpitTileValue} numberOfLines={1}>
        {value}
      </Text>
      {hint ? (
        <Text style={styles.workspaceCockpitTileHint} numberOfLines={1}>
          {hint}
        </Text>
      ) : null}
    </Pressable>
  );
});

export const DecisionCockpitAction = React.memo(function DecisionCockpitAction({
  testID,
  label,
  onPress,
  disabled,
  primary,
}: {
  testID?: string;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      style={[
        styles.workspaceCockpitAction,
        primary && styles.workspaceCockpitActionPrimary,
        disabled && styles.workspaceCockpitDisabled,
      ]}
      onPress={onPress}
      disabled={disabled}
    >
      <Text
        style={[
          styles.workspaceCockpitActionText,
          primary && styles.workspaceCockpitActionTextPrimary,
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
});

export const Meta = React.memo(function Meta({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.metaItem}>
      <Text style={styles.metaLabel}>{label}</Text>
      <Text style={styles.metaValue} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
});
