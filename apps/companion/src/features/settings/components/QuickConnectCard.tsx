import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';

import { ACCOUNT_SESSION_CONTROL, SIGN_IN_FIELD_PLACEHOLDER } from '@farmslot/protocol';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import { colors } from '../../../lib/theme';
import { settingsStyles as styles } from '../settings.styles';

export interface QuickConnectCardProps {
  visible: boolean;
  signedOut: boolean;
  profileCount: number;
  lastSyncError: string | null;
  gatewayCompatibilityHint: string | null;
  pairingImportMessage: string | null;
  showInlineAuth: boolean;
  authUsername: string;
  authSecret: string;
  authUsernameShown: boolean;
  signingIn: boolean;
  onOpenPairingScanner: () => void;
  onOpenGatewaySheet: () => void;
  onChangeAuthUsername: (value: string) => void;
  onChangeAuthSecret: (value: string) => void;
  onShowAuthUsername: () => void;
  onSaveAuth: () => void;
}

export function QuickConnectCard({
  visible,
  signedOut,
  profileCount,
  lastSyncError,
  gatewayCompatibilityHint,
  pairingImportMessage,
  showInlineAuth,
  authUsername,
  authSecret,
  authUsernameShown,
  signingIn,
  onOpenPairingScanner,
  onOpenGatewaySheet,
  onChangeAuthUsername,
  onChangeAuthSecret,
  onShowAuthUsername,
  onSaveAuth,
}: QuickConnectCardProps) {
  if (!visible) return null;

  return (
    <View style={styles.quickConnectCard} testID="settings-quick-connect">
      <View style={styles.quickConnectHeader}>
        <Ionicons name="radio-outline" size={18} color={colors.statusWarn} />
        <Text style={styles.quickConnectTitle}>
          {signedOut
            ? 'Sign in or pair a gateway'
            : profileCount === 0
              ? 'Connect your first gateway'
              : 'Gateway needs attention'}
        </Text>
      </View>
      <Text style={styles.quickConnectBody}>
        {signedOut
          ? ACCOUNT_SESSION_CONTROL.signedOut
          : (lastSyncError ??
            gatewayCompatibilityHint ??
            'Scan a Command Center QR code or enter credentials to reconnect.')}
      </Text>
      {pairingImportMessage ? (
        <Text style={styles.pairingImportText}>{pairingImportMessage}</Text>
      ) : null}
      <View style={styles.quickConnectButtons}>
        <ScalePressable
          testID="settings-quick-pair-qr"
          accessibilityRole="button"
          haptic="selection"
          style={[styles.quickBtn, styles.quickBtnPrimary]}
          onPress={onOpenPairingScanner}
        >
          <Ionicons name="qr-code-outline" size={15} color={colors.bgBase} />
          <Text style={styles.quickBtnPrimaryText}>Pair QR</Text>
        </ScalePressable>
        <ScalePressable
          testID="settings-quick-manage-profiles"
          accessibilityRole="button"
          haptic="selection"
          style={[styles.quickBtn, styles.quickBtnSecondary]}
          onPress={onOpenGatewaySheet}
        >
          <Text style={styles.quickBtnSecondaryText}>All Profiles</Text>
        </ScalePressable>
      </View>

      {showInlineAuth ? (
        <View style={styles.inlineAuthBlock}>
          {authUsernameShown ? (
            <TextInput
              style={styles.inlineInput}
              value={authUsername}
              onChangeText={onChangeAuthUsername}
              placeholder="Username"
              placeholderTextColor={colors.textMuted}
              autoCapitalize="none"
              autoCorrect={false}
              textContentType="username"
              testID="gateway-auth-username"
            />
          ) : null}
          <TextInput
            style={styles.inlineInput}
            value={authSecret}
            onChangeText={onChangeAuthSecret}
            placeholder={SIGN_IN_FIELD_PLACEHOLDER}
            placeholderTextColor={colors.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            textContentType="password"
            testID="gateway-auth-secret"
          />
          <View style={styles.inlineAuthActions}>
            {authUsernameShown ? null : (
              <Pressable testID="gateway-auth-switch-user" onPress={onShowAuthUsername}>
                <Text style={styles.inlineLink}>Another user</Text>
              </Pressable>
            )}
            <ScalePressable
              testID="gateway-auth-save"
              accessibilityRole="button"
              haptic="selection"
              style={[styles.inlineSaveBtn, signingIn && styles.disabledButton]}
              disabled={signingIn}
              onPress={onSaveAuth}
            >
              <Text style={styles.inlineSaveText}>{signingIn ? 'Signing in…' : 'Sign in'}</Text>
            </ScalePressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}
