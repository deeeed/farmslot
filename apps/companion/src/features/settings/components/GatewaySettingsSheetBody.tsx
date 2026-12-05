import React from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import {
  ACCOUNT_SESSION_CONTROL,
  type PersonDeviceSession,
  personSessionCaption,
  SIGN_IN_FIELD_PLACEHOLDER,
} from '@farmslot/protocol';

import {
  connectionHealthLabel,
  type ConnectionHealthState,
  formatLastGatewayResponse,
} from '../../../lib/connection-liveness';
import type { GatewayProfile } from '../../../lib/gateway-profiles';
import { baseStyles, colors, fonts, radii, spacing } from '../../../lib/theme';
import {
  formatProfileKind,
  type ProfileConnectionTestState,
} from '../use-gateway-profile-controller';

import { CommandCenterUrlEditor } from './CommandCenterUrlEditor';

export interface GatewaySettingsSheetBodyProps {
  healthStatus: ConnectionHealthState;
  gatewayUrl: string;
  activeProfile: GatewayProfile | undefined;
  displayedProfiles: GatewayProfile[];
  lastSuccessfulProbeAt: number | null;
  lastProbeLatencyMs: number | null;
  gatewayCompatibilityHint: string | null;
  personSession: PersonDeviceSession | null;
  signedOut: boolean;
  signingOut: boolean;
  connectionTestsInProgress: boolean;
  testingAllProfiles: boolean;
  profileConnectionTests: Record<string, ProfileConnectionTestState>;
  pairingImportMessage: string | null;
  advancedGatewaySetupOpen: boolean;
  showProfileAuthSetup: boolean;
  urlInput: string;
  manualUrlValidationInProgress: boolean;
  profileName: string;
  profileKind: GatewayProfile['kind'];
  authUsername: string;
  authSecret: string;
  authUsernameShown: boolean;
  addProfileAuthUsername: string;
  addProfileAuthSecret: string;
  addProfileAuthUsernameShown: boolean;
  signingIn: boolean;
  onSignOut: () => void;
  onOpenPairingScanner: () => void;
  onTestAllProfiles: () => void;
  onActivateProfile: (profile: GatewayProfile) => void;
  onTestProfile: (profile: GatewayProfile) => void;
  onDeleteProfile: (profile: GatewayProfile) => void;
  onResetSavedProfiles: () => void;
  onToggleAdvancedGatewaySetup: () => void;
  onChangeUrlInput: (value: string) => void;
  onSaveCurrentUrl: () => void;
  onChangeAuthUsername: (value: string) => void;
  onChangeAuthSecret: (value: string) => void;
  onShowAuthUsername: () => void;
  onSaveAuth: () => void;
  onChangeProfileName: (value: string) => void;
  onChangeProfileKind: (kind: GatewayProfile['kind']) => void;
  onChangeAddProfileAuthUsername: (value: string) => void;
  onChangeAddProfileAuthSecret: (value: string) => void;
  onShowAddProfileAuthUsername: () => void;
  onAddProfile: () => void;
}

const PROFILE_KINDS: readonly GatewayProfile['kind'][] = ['remote', 'tailnet', 'custom', 'lan'];

export function GatewaySettingsSheetBody({
  healthStatus,
  gatewayUrl,
  activeProfile,
  displayedProfiles,
  lastSuccessfulProbeAt,
  lastProbeLatencyMs,
  gatewayCompatibilityHint,
  personSession,
  signedOut,
  signingOut,
  connectionTestsInProgress,
  testingAllProfiles,
  profileConnectionTests,
  pairingImportMessage,
  advancedGatewaySetupOpen,
  showProfileAuthSetup,
  urlInput,
  manualUrlValidationInProgress,
  profileName,
  profileKind,
  authUsername,
  authSecret,
  authUsernameShown,
  addProfileAuthUsername,
  addProfileAuthSecret,
  addProfileAuthUsernameShown,
  signingIn,
  onSignOut,
  onOpenPairingScanner,
  onTestAllProfiles,
  onActivateProfile,
  onTestProfile,
  onDeleteProfile,
  onResetSavedProfiles,
  onToggleAdvancedGatewaySetup,
  onChangeUrlInput,
  onSaveCurrentUrl,
  onChangeAuthUsername,
  onChangeAuthSecret,
  onShowAuthUsername,
  onSaveAuth,
  onChangeProfileName,
  onChangeProfileKind,
  onChangeAddProfileAuthUsername,
  onChangeAddProfileAuthSecret,
  onShowAddProfileAuthUsername,
  onAddProfile,
}: GatewaySettingsSheetBodyProps) {
  const statusColor =
    healthStatus === 'healthy'
      ? colors.statusOk
      : healthStatus === 'disconnected'
        ? colors.statusFail
        : colors.statusWarn;

  return (
    <View style={styles.stack}>
      <View style={styles.sectionCard}>
        <View style={styles.statusRow}>
          <Text style={styles.cardTitle}>Gateway Connection</Text>
          <View style={styles.statusValue}>
            <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
            <Text style={baseStyles.textPrimary}>{connectionHealthLabel(healthStatus)}</Text>
          </View>
        </View>
        <Text style={styles.helperTextNoMargin}>
          {activeProfile
            ? `${healthStatus === 'healthy' ? 'Active & connected' : 'Active'}: ${activeProfile.name} · ${formatProfileKind(activeProfile.kind)} · ${connectionHealthLabel(healthStatus)}`
            : gatewayUrl
              ? `Manual URL · ${gatewayUrl}`
              : 'No gateway profile selected.'}
        </Text>
        {activeProfile ? (
          <Text style={styles.helperTextNoMargin}>
            Last successful response: {formatLastGatewayResponse(lastSuccessfulProbeAt)}
            {lastProbeLatencyMs === null ? '' : ` · ${lastProbeLatencyMs}ms`}
          </Text>
        ) : null}
        {gatewayCompatibilityHint ? (
          <Text style={[styles.helperTextNoMargin, styles.connectionTestFailed]}>
            {gatewayCompatibilityHint}
          </Text>
        ) : null}
      </View>

      <View style={styles.sectionCard}>
        <View style={styles.headerRow}>
          <View style={styles.headerCopy}>
            <Text style={styles.cardTitle}>Pair from Command Center</Text>
            <Text style={styles.helperTextNoMargin}>
              Scan a Command Center QR to import gateway profiles and select the best reachable one.
            </Text>
          </View>
          <Pressable style={[styles.button, styles.compactButton]} onPress={onOpenPairingScanner}>
            <Text style={styles.buttonText}>Pair QR</Text>
          </Pressable>
        </View>
        {pairingImportMessage ? (
          <Text style={styles.pairingImportText}>{pairingImportMessage}</Text>
        ) : null}
      </View>

      <View style={styles.sectionCard}>
        <View style={styles.headerRow}>
          <View style={styles.headerCopy}>
            <Text style={styles.cardTitle}>Account</Text>
            {personSession !== null ? (
              <Text style={styles.helperTextNoMargin}>{personSessionCaption(personSession)}</Text>
            ) : null}
          </View>
          <Pressable
            testID="settings-sheet-account-sign-out"
            accessibilityRole="button"
            style={[
              styles.button,
              styles.secondaryButton,
              styles.compactButton,
              (signedOut || signingOut || connectionTestsInProgress) && styles.disabledButton,
            ]}
            onPress={onSignOut}
            disabled={signedOut || signingOut || connectionTestsInProgress}
          >
            <Text style={styles.buttonText}>Sign out…</Text>
          </Pressable>
        </View>
        {signedOut ? (
          <Text style={styles.helperTextNoMargin}>{ACCOUNT_SESSION_CONTROL.signedOut}</Text>
        ) : null}
      </View>

      <View style={styles.sectionCard}>
        <View style={styles.headerRow}>
          <View style={styles.headerCopy}>
            <Text style={styles.cardTitle}>Connection profiles</Text>
            <Text style={styles.helperTextNoMargin}>
              Testing never switches. Switching validates first.
            </Text>
          </View>
          {displayedProfiles.length > 0 ? (
            <Pressable
              style={styles.profileTestAllButton}
              onPress={onTestAllProfiles}
              disabled={connectionTestsInProgress}
            >
              <Text style={styles.profileActionButtonText}>
                {testingAllProfiles ? 'Testing…' : 'Test all'}
              </Text>
            </Pressable>
          ) : null}
        </View>

        <View style={styles.profileList}>
          {displayedProfiles.length === 0 ? (
            <View style={styles.emptyProfileCard}>
              <Text style={styles.profileName}>No profiles yet</Text>
              <Text style={styles.helperTextNoMargin}>Pair from QR to add a gateway profile.</Text>
            </View>
          ) : (
            displayedProfiles.map((profile) => {
              const selected = profile.id === activeProfile?.id && !signedOut;
              const connectionTest = profileConnectionTests[profile.id];
              const testInProgress = connectionTest?.status === 'testing';
              const activeBadge =
                healthStatus === 'healthy'
                  ? 'Active · Connected'
                  : `Active · ${connectionHealthLabel(healthStatus)}`;
              return (
                <View
                  key={profile.id}
                  style={[styles.profileCard, selected && styles.profileCardActive]}
                >
                  <View style={styles.profileBody}>
                    <View style={styles.profileHeader}>
                      <Text style={styles.profileName}>{profile.name}</Text>
                      <View style={styles.profileBadges}>
                        <Text style={styles.profileBadge}>{formatProfileKind(profile.kind)}</Text>
                        {selected ? (
                          <Text style={[styles.profileBadge, { color: statusColor }]}>
                            {activeBadge}
                          </Text>
                        ) : null}
                      </View>
                    </View>
                    <Text style={styles.profileUrl}>{profile.url}</Text>
                    <Text style={styles.profileAuth}>
                      Auth:{' '}
                      {profile.authMode && profile.authMode !== 'none' ? profile.authMode : 'none'}
                    </Text>
                    <CommandCenterUrlEditor profile={profile} />
                  </View>
                  <View style={styles.profileActions}>
                    {selected ? (
                      <View style={[styles.profileActionButton, styles.profileActionButtonActive]}>
                        <Text style={styles.profileActionButtonTextActive}>Current profile</Text>
                      </View>
                    ) : (
                      <Pressable
                        style={styles.profileActionButton}
                        onPress={() => onActivateProfile(profile)}
                        disabled={connectionTestsInProgress}
                      >
                        <Text style={styles.profileActionButtonText}>Switch to this</Text>
                      </Pressable>
                    )}
                    <Pressable
                      style={styles.profileTestButton}
                      onPress={() => onTestProfile(profile)}
                      disabled={connectionTestsInProgress}
                    >
                      <Text style={styles.profileActionButtonText}>
                        {testInProgress ? 'Testing…' : 'Test'}
                      </Text>
                    </Pressable>
                    {!profile.readonly ? (
                      <Pressable
                        style={styles.deleteButton}
                        onPress={() => onDeleteProfile(profile)}
                      >
                        <Text style={styles.deleteText}>Delete</Text>
                      </Pressable>
                    ) : null}
                  </View>
                  {connectionTest ? (
                    <Text
                      style={[
                        styles.profileConnectionTestResult,
                        connectionTest.status === 'failed'
                          ? styles.connectionTestFailed
                          : connectionTest.status === 'healthy'
                            ? styles.connectionTestOk
                            : styles.connectionTestTesting,
                      ]}
                    >
                      {connectionTest.message}
                    </Text>
                  ) : null}
                </View>
              );
            })
          )}
        </View>

        {displayedProfiles.some((profile) => !profile.readonly) ? (
          <Pressable style={styles.profileResetButton} onPress={onResetSavedProfiles}>
            <Text style={styles.deleteText}>Reset saved profiles</Text>
          </Pressable>
        ) : null}

        <Pressable style={styles.advancedToggle} onPress={onToggleAdvancedGatewaySetup}>
          <Text style={styles.advancedToggleText}>
            {advancedGatewaySetupOpen ? 'Hide manual setup' : 'Advanced manual setup'}
          </Text>
        </Pressable>

        {advancedGatewaySetupOpen ? (
          <View style={styles.manualBlock}>
            <View style={styles.field}>
              <Text style={styles.label}>Gateway URL</Text>
              <TextInput
                style={styles.input}
                value={urlInput}
                onChangeText={onChangeUrlInput}
                placeholder="ws://your-mac.local:<port>/ws or wss://your-gateway.example/ws"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
              />
            </View>
            <Pressable
              style={[styles.button, styles.secondaryButton]}
              onPress={onSaveCurrentUrl}
              disabled={manualUrlValidationInProgress}
            >
              <Text style={styles.buttonText}>
                {manualUrlValidationInProgress ? 'Validating…' : 'Validate & use URL'}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      {showProfileAuthSetup ? (
        <>
          <View style={styles.sectionCard}>
            <Text style={styles.cardTitle}>Profile Auth</Text>
            <Text style={styles.helperTextNoMargin}>
              A password or pairing code starts a device session; only that session is kept in
              SecureStore. Leave it empty for a local gateway that needs no sign-in.
            </Text>
            {authUsernameShown ? (
              <View style={styles.field}>
                <Text style={styles.label}>Username</Text>
                <TextInput
                  style={styles.input}
                  value={authUsername}
                  onChangeText={onChangeAuthUsername}
                  placeholder="Username"
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType="username"
                  testID="gateway-auth-username"
                />
              </View>
            ) : null}
            <View style={styles.field}>
              <Text style={styles.label}>Sign in</Text>
              <TextInput
                style={styles.input}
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
            </View>
            {authUsernameShown ? null : (
              <Pressable testID="gateway-auth-switch-user" onPress={onShowAuthUsername}>
                <Text style={styles.linkText}>Sign in as another user</Text>
              </Pressable>
            )}
            <Pressable
              testID="gateway-auth-save"
              style={[styles.button, signingIn && styles.disabledButton]}
              disabled={signingIn}
              onPress={onSaveAuth}
            >
              <Text style={styles.buttonText}>Save Auth for Active Profile</Text>
            </Pressable>
          </View>

          <View style={styles.sectionCard}>
            <Text style={styles.cardTitle}>Add Profile</Text>
            <View style={styles.field}>
              <Text style={styles.label}>Profile name</Text>
              <TextInput
                style={styles.input}
                value={profileName}
                onChangeText={onChangeProfileName}
                placeholder="Cloudflare / remote"
                placeholderTextColor={colors.textMuted}
                autoCapitalize="words"
              />
            </View>
            <View style={styles.modeRow}>
              {PROFILE_KINDS.map((kind) => (
                <Pressable
                  key={kind}
                  style={[styles.modeChip, profileKind === kind && styles.modeChipActive]}
                  onPress={() => onChangeProfileKind(kind)}
                >
                  <Text style={[styles.modeText, profileKind === kind && styles.modeTextActive]}>
                    {kind}
                  </Text>
                </Pressable>
              ))}
            </View>
            {addProfileAuthUsernameShown ? (
              <View style={styles.field}>
                <Text style={styles.label}>Username (new profile)</Text>
                <TextInput
                  style={styles.input}
                  value={addProfileAuthUsername}
                  onChangeText={onChangeAddProfileAuthUsername}
                  placeholder="Username"
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  textContentType="username"
                  testID="add-profile-auth-username"
                />
              </View>
            ) : null}
            <View style={styles.field}>
              <Text style={styles.label}>Sign in (optional)</Text>
              <TextInput
                style={styles.input}
                value={addProfileAuthSecret}
                onChangeText={onChangeAddProfileAuthSecret}
                placeholder={SIGN_IN_FIELD_PLACEHOLDER}
                placeholderTextColor={colors.textMuted}
                autoCapitalize="none"
                autoCorrect={false}
                secureTextEntry
                textContentType="password"
                testID="add-profile-auth-secret"
              />
            </View>
            {addProfileAuthUsernameShown ? null : (
              <Pressable
                testID="add-profile-auth-switch-user"
                onPress={onShowAddProfileAuthUsername}
              >
                <Text style={styles.linkText}>Sign in as another user</Text>
              </Pressable>
            )}
            <Pressable
              style={[styles.button, signingIn && styles.disabledButton]}
              disabled={signingIn}
              onPress={onAddProfile}
            >
              <Text style={styles.buttonText}>Add Profile from URL</Text>
            </Pressable>
            <Text style={styles.helperTextNoMargin}>
              LAN and tailnet profiles can use ws:// on trusted private networks. Remote profiles
              require wss://; TLS termination can be handled by your port-forward/proxy setup.
            </Text>
          </View>
        </>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  stack: {
    gap: spacing.lg,
  },
  sectionCard: {
    backgroundColor: colors.bgCard,
    borderColor: colors.borderSubtle,
    borderRadius: radii.lg,
    borderWidth: 1,
    gap: spacing.md,
    padding: spacing.lg,
  },
  cardTitle: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd + 1,
    fontWeight: '700',
  },
  statusRow: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  statusValue: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  statusDot: {
    borderRadius: 4,
    height: 8,
    width: 8,
  },
  headerRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
  },
  headerCopy: {
    flex: 1,
    gap: spacing.xs,
    minWidth: 0,
  },
  helperTextNoMargin: {
    color: colors.textMuted,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
  linkText: {
    color: colors.accent,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  pairingImportText: {
    color: colors.statusOk,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
  },
  profileList: {
    gap: spacing.md,
  },
  emptyProfileCard: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderStyle: 'dashed',
    borderWidth: 1,
    gap: spacing.xs,
    padding: spacing.lg,
  },
  profileCard: {
    backgroundColor: colors.bgSurface,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    overflow: 'hidden',
  },
  profileCardActive: {
    borderColor: colors.accent,
  },
  profileBody: {
    padding: spacing.lg,
  },
  profileHeader: {
    flexDirection: 'row',
    gap: spacing.md,
    justifyContent: 'space-between',
    marginBottom: spacing.xs,
  },
  profileBadges: {
    alignItems: 'flex-end',
    gap: spacing.xs,
  },
  profileName: {
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    fontWeight: '600',
  },
  profileBadge: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  profileUrl: {
    color: colors.textSecondary,
    fontFamily: fonts.mono,
    fontSize: fonts.sizeXs,
  },
  profileAuth: {
    color: colors.textMuted,
    fontSize: fonts.sizeXs,
    marginTop: spacing.xs,
    textTransform: 'uppercase',
  },
  profileActions: {
    borderTopColor: colors.borderSubtle,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
  },
  profileActionButton: {
    flex: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  profileActionButtonActive: {
    backgroundColor: colors.accent + '18',
  },
  profileActionButtonText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  profileActionButtonTextActive: {
    color: colors.statusOk,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  profileTestButton: {
    borderLeftColor: colors.borderSubtle,
    borderLeftWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  profileTestAllButton: {
    borderColor: colors.borderStrong,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  profileConnectionTestResult: {
    borderTopColor: colors.borderSubtle,
    borderTopWidth: StyleSheet.hairlineWidth,
    fontSize: fonts.sizeSm,
    lineHeight: 18,
    padding: spacing.md,
  },
  profileResetButton: {
    alignItems: 'center',
    borderColor: colors.statusFail + '80',
    borderRadius: radii.md,
    borderWidth: 1,
    paddingVertical: spacing.md,
  },
  deleteButton: {
    borderLeftColor: colors.borderSubtle,
    borderLeftWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  deleteText: {
    color: colors.statusFail,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  advancedToggle: {
    alignItems: 'center',
    borderColor: colors.borderStrong,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingVertical: spacing.md,
  },
  advancedToggleText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
  },
  manualBlock: {
    gap: spacing.md,
  },
  field: {
    gap: spacing.xs + 2,
  },
  label: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '600',
  },
  input: {
    backgroundColor: colors.bgInput,
    borderColor: colors.borderSubtle,
    borderRadius: radii.md,
    borderWidth: 1,
    color: colors.textPrimary,
    fontSize: fonts.sizeMd,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md + 2,
  },
  modeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  modeChip: {
    borderColor: colors.borderStrong,
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  modeChipActive: {
    backgroundColor: colors.accent,
    borderColor: colors.accent,
  },
  modeText: {
    color: colors.textSecondary,
    fontSize: fonts.sizeSm,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  modeTextActive: {
    color: '#fff',
  },
  button: {
    alignItems: 'center',
    backgroundColor: colors.accent,
    borderRadius: radii.md,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md + 2,
  },
  compactButton: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm + 4,
  },
  secondaryButton: {
    backgroundColor: colors.bgCardHover,
  },
  disabledButton: {
    opacity: 0.5,
  },
  buttonText: {
    color: '#fff',
    fontSize: fonts.sizeSm + 1,
    fontWeight: '700',
  },
  connectionTestOk: {
    color: colors.statusOk,
  },
  connectionTestFailed: {
    color: colors.statusFail,
  },
  connectionTestTesting: {
    color: colors.statusWarn,
  },
});
