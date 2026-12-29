import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { connectionStyles as styles } from '../styles/native-connection.styles';

import { OptionHeader } from './OptionHeader';

export function ScanQrCard({
  disabled,
  pairing,
  onScan,
}: {
  disabled: boolean;
  pairing: boolean;
  onScan: () => void;
}) {
  return (
    <View style={[styles.card, styles.cardPrimary]}>
      <OptionHeader
        icon="qr-code-outline"
        title="Scan the pairing QR"
        hint="Fastest when your computer is in front of you."
      />
      <View style={styles.hintBox}>
        <Text style={styles.hint}>
          <Text style={styles.hintStrong}>Command Center: </Text>
          click the connection status, then Generate QR.
        </Text>
        <Text style={styles.hint}>
          <Text style={styles.hintStrong}>Terminal: </Text>
          run <Text style={styles.code}>farmslot pair</Text>.
        </Text>
      </View>
      <Pressable
        testID="companion-connection-scan-qr"
        accessibilityRole="button"
        accessibilityState={{ disabled }}
        style={[styles.primaryButton, disabled && styles.disabled]}
        disabled={disabled}
        onPress={onScan}
      >
        <Text style={styles.primaryButtonText}>{pairing ? 'Pairing…' : 'Scan pairing QR'}</Text>
      </Pressable>
    </View>
  );
}
