import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import * as Linking from 'expo-linking';
import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';

import {
  BottomSheet,
  BottomSheetHeader,
  BottomSheetScrollView,
} from '../../../components/BottomSheet';
import { colors } from '../../../lib/theme';
import { connectionStyles as styles } from '../styles/native-connection.styles';

const INSTALL_COMMAND =
  'curl -fsSL https://raw.githubusercontent.com/deeeed/farmslot/main/install.sh | bash';
const QUICKSTART_URL = 'https://farmslot.io/docs/guides/getting-started';

const STEPS = [
  {
    id: 'install',
    title: 'Install Farmslot on your Mac or Linux machine',
    command: INSTALL_COMMAND,
  },
  { id: 'up', title: 'Start the gateway and Command Center', command: 'farmslot up' },
  { id: 'pair', title: 'Show the pairing QR, then scan it here', command: 'farmslot pair' },
] as const;

export function NoGatewaySheet({
  visible,
  onClose,
  onDismiss,
  onTryPreview,
}: {
  visible: boolean;
  onClose: () => void;
  onDismiss: () => void;
  onTryPreview: () => void;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const copy = async (id: string, command: string) => {
    try {
      await Clipboard.setStringAsync(command);
      setProblem(null);
      setCopied(id);
    } catch {
      // The command stays on screen to type by hand.
      setProblem('Could not copy the command.');
    }
  };
  const openQuickstart = async () => {
    try {
      await Linking.openURL(QUICKSTART_URL);
    } catch {
      // No browser took the link; its address is enough to open it elsewhere.
      setProblem(`Could not open the browser. Visit ${QUICKSTART_URL}`);
    }
  };
  return (
    <BottomSheet
      visible={visible}
      testID="companion-no-gateway-sheet"
      onClose={onClose}
      onDismiss={onDismiss}
      header={
        <BottomSheetHeader
          title="Start your own gateway"
          subtitle="It runs on your computer, where your agents work."
          closeTestID="companion-no-gateway-close"
          onClose={onClose}
        />
      }
    >
      <BottomSheetScrollView contentContainerStyle={styles.sheetBody}>
        {STEPS.map((step, index) => (
          <View key={step.id} style={styles.sheetStep}>
            <Text style={styles.cardTitle}>
              {index + 1}. {step.title}
            </Text>
            <Pressable
              testID={`companion-no-gateway-copy-${step.id}`}
              accessibilityRole="button"
              accessibilityLabel={`Copy command: ${step.command}`}
              style={styles.command}
              onPress={() => void copy(step.id, step.command)}
            >
              <Text style={[styles.commandText, styles.grow]}>{step.command}</Text>
              <Ionicons
                name={copied === step.id ? 'checkmark' : 'copy-outline'}
                size={17}
                color={copied === step.id ? colors.statusOk : colors.textMuted}
              />
            </Pressable>
          </View>
        ))}
        {problem ? <Text style={styles.error}>{problem}</Text> : null}
        <Pressable
          testID="companion-no-gateway-quickstart"
          accessibilityRole="link"
          style={styles.secondaryButton}
          onPress={() => void openQuickstart()}
        >
          <Text style={styles.secondaryButtonText}>Open the quickstart on farmslot.io</Text>
        </Pressable>
        <Pressable
          testID="companion-no-gateway-preview"
          accessibilityRole="button"
          style={styles.primaryButton}
          onPress={onTryPreview}
        >
          <Text style={styles.primaryButtonText}>Try interactive preview</Text>
        </Pressable>
      </BottomSheetScrollView>
    </BottomSheet>
  );
}
