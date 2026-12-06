import React, { type ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';

import { type RunDecision } from '@farmslot/protocol';

import { familyWorkspaceStyles as styles } from '../styles/family-workspace.styles';

export const FamilyCockpitTile = React.memo(function FamilyCockpitTile({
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
      style={[styles.familyCockpitTile, disabled && styles.familyCockpitDisabled]}
      onPress={onPress}
      disabled={disabled}
    >
      <Text style={styles.familyCockpitTileLabel}>{label}</Text>
      <Text style={styles.familyCockpitTileValue} numberOfLines={1}>
        {value}
      </Text>
      {hint ? (
        <Text style={styles.familyCockpitTileHint} numberOfLines={1}>
          {hint}
        </Text>
      ) : null}
    </Pressable>
  );
});

export const FamilyCockpitAction = React.memo(function FamilyCockpitAction({
  label,
  onPress,
  disabled,
  primary,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  primary?: boolean;
}) {
  return (
    <Pressable
      style={[
        styles.familyCockpitAction,
        primary && styles.familyCockpitActionPrimary,
        disabled && styles.familyCockpitDisabled,
      ]}
      onPress={onPress}
      disabled={disabled}
    >
      <Text
        style={[styles.familyCockpitActionText, primary && styles.familyCockpitActionTextPrimary]}
      >
        {label}
      </Text>
    </Pressable>
  );
});

export const RetroAction = React.memo(function RetroAction({
  label,
  value,
  onPress,
  primary,
  disabled,
}: {
  label: string;
  value: string;
  onPress: () => void;
  primary?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      style={[
        styles.retroActionButton,
        primary && styles.retroActionButtonPrimary,
        disabled && styles.familyCockpitDisabled,
      ]}
      onPress={onPress}
      disabled={disabled}
    >
      <Text style={[styles.retroActionText, primary && styles.retroActionTextPrimary]}>
        {label}
      </Text>
      <Text style={styles.retroActionValue} numberOfLines={1}>
        {value}
      </Text>
    </Pressable>
  );
});

export const ArtifactCell = React.memo(function ArtifactCell({
  children,
}: {
  children: ReactNode;
}) {
  return <View style={styles.artifactCell}>{children}</View>;
});

export const Metric = React.memo(function Metric({
  label,
  value,
  compact = false,
  onPress,
  disabled,
}: {
  label: string;
  value: string;
  compact?: boolean;
  onPress?: () => void;
  disabled?: boolean;
}) {
  const content = (
    <>
      <Text style={styles.metricLabel}>{label}</Text>
      <Text style={styles.metricValue} numberOfLines={1}>
        {value}
      </Text>
    </>
  );
  if (onPress) {
    return (
      <Pressable
        style={[
          styles.metricItem,
          compact && styles.metricItemCompact,
          disabled && styles.familyCockpitDisabled,
        ]}
        onPress={onPress}
        disabled={disabled}
      >
        {content}
      </Pressable>
    );
  }
  return <View style={[styles.metricItem, compact && styles.metricItemCompact]}>{content}</View>;
});

export const InlineActionButton = React.memo(function InlineActionButton({
  label,
  onPress,
  active,
  highlight,
  disabled,
}: {
  label: string;
  onPress: () => void;
  active?: boolean;
  highlight?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      style={[
        styles.inlineButton,
        active && styles.inlineButtonActive,
        highlight && styles.reviewButton,
      ]}
      disabled={disabled}
      onPress={onPress}
    >
      <Text
        style={[
          styles.inlineButtonText,
          active && styles.inlineButtonTextActive,
          highlight && styles.reviewButtonText,
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
});

export const DecisionGateButtons = React.memo(function DecisionGateButtons({
  readyDecision,
  reviewGateDecision,
  retroDecision,
  onOpenDecision,
}: {
  readyDecision?: RunDecision | null;
  reviewGateDecision?: RunDecision | null;
  retroDecision?: RunDecision | null;
  onOpenDecision: (decisionId: string) => void;
}) {
  return (
    <>
      {readyDecision ? (
        <InlineActionButton
          label="Ready"
          highlight={!readyDecision.resolvedAt}
          onPress={() => onOpenDecision(readyDecision.id)}
        />
      ) : null}
      {reviewGateDecision ? (
        <InlineActionButton
          label="Review"
          highlight={!reviewGateDecision.resolvedAt}
          onPress={() => onOpenDecision(reviewGateDecision.id)}
        />
      ) : null}
      {retroDecision ? (
        <InlineActionButton
          label="Retro"
          highlight={!retroDecision.resolvedAt}
          onPress={() => onOpenDecision(retroDecision.id)}
        />
      ) : null}
    </>
  );
});
