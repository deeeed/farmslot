import React from 'react';
import { ActivityIndicator, Text, View } from 'react-native';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import { colors } from '../../../lib/theme';
import { settingsStyles as styles } from '../settings.styles';

export interface MicrophoneSetupCardProps {
  visible: boolean;
  blocked: boolean;
  attentionColor: string;
  title: string;
  body: string;
  actionLabel: string | null;
  isRequesting: boolean;
  onRequestPermission: () => void;
}

export function MicrophoneSetupCard({
  visible,
  blocked,
  attentionColor,
  title,
  body,
  actionLabel,
  isRequesting,
  onRequestPermission,
}: MicrophoneSetupCardProps) {
  if (!visible) return null;

  return (
    <View
      style={[
        styles.requiredSetupCard,
        {
          backgroundColor: attentionColor + '14',
          borderColor: attentionColor + '88',
        },
      ]}
    >
      <View style={styles.requiredSetupCopy}>
        <Text style={[styles.requiredSetupEyebrow, { color: attentionColor }]}>
          {blocked ? 'Microphone permission blocked' : 'Voice mode setup required'}
        </Text>
        <Text style={styles.requiredSetupTitle}>{title}</Text>
        <Text style={styles.requiredSetupText}>{body}</Text>
      </View>
      {actionLabel ? (
        <ScalePressable
          haptic="selection"
          style={[styles.requiredSetupButton, isRequesting && styles.disabledButton]}
          onPress={onRequestPermission}
          disabled={isRequesting}
        >
          <Text style={styles.requiredSetupButtonText}>{actionLabel}</Text>
        </ScalePressable>
      ) : (
        <ActivityIndicator color={colors.statusWarn} />
      )}
    </View>
  );
}
