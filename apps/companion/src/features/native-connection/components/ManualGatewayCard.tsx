import { Ionicons } from '@expo/vector-icons';
import React, { useState } from 'react';
import { Keyboard, Pressable, Text, TextInput, View } from 'react-native';

import { SIGN_IN_FIELD_PLACEHOLDER } from '@farmslot/protocol';

import { testGatewayConnection } from '../../../lib/gateway-connection-test';
import { colors } from '../../../lib/theme';
import {
  connectionTestFailure,
  type ConnectionTestReport,
  gatewayUrlProblem,
} from '../connection-guide-model';
import { connectionStyles as styles } from '../styles/native-connection.styles';
import type { useNativeConnectionController } from '../use-native-connection-controller';

import { OptionHeader } from './OptionHeader';

type Controller = ReturnType<typeof useNativeConnectionController>;
type TestState = { url: string; report: ConnectionTestReport | null };

/** Asks the typed address for an answer without sending any credential. */
function useConnectionTest(url: string) {
  const target = url.trim();
  const [test, setTest] = useState<TestState | null>(null);
  // An answer for an address edited since says nothing about the current one.
  const current = test?.url === target ? test : null;
  const run = async () => {
    // The answer appears under the field, where the keyboard would cover it.
    Keyboard.dismiss();
    const problem = gatewayUrlProblem(target);
    if (problem) {
      setTest({ url: target, report: { tone: 'fail', message: problem } });
      return;
    }
    setTest({ url: target, report: null });
    let report: ConnectionTestReport;
    try {
      const { latencyMs } = await testGatewayConnection(target);
      report = { tone: 'ok', message: `Gateway answered in ${latencyMs} ms. No sign-in needed.` };
    } catch (error) {
      report = connectionTestFailure(target, error);
    }
    setTest((latest) => (latest?.url === target ? { url: target, report } : latest));
  };
  return { testing: current !== null && current.report === null, report: current?.report, run };
}

export function ManualGatewayCard({
  vm,
  actions,
}: {
  vm: Controller['viewModel'];
  actions: Controller['actions'];
}) {
  return (
    <View style={styles.card}>
      <Pressable
        testID="companion-connection-manual-toggle"
        accessibilityRole="button"
        accessibilityLabel={vm.manualOpen ? 'Hide manual setup' : 'Enter details manually'}
        accessibilityState={{ expanded: vm.manualOpen }}
        onPress={actions.toggleManual}
      >
        <OptionHeader
          icon="create-outline"
          title="Enter details manually"
          hint="A LAN or Tailscale address, plus your sign-in."
          trailing={
            <Ionicons
              name={vm.manualOpen ? 'chevron-up' : 'chevron-down'}
              size={18}
              color={colors.textMuted}
            />
          }
        />
      </Pressable>
      {vm.manualOpen ? <ManualGatewayForm vm={vm} actions={actions} /> : null}
    </View>
  );
}

function ManualGatewayForm({
  vm,
  actions,
}: {
  vm: Controller['viewModel'];
  actions: Controller['actions'];
}) {
  const test = useConnectionTest(vm.url);
  return (
    <View style={styles.form}>
      <Text style={styles.label}>Name</Text>
      <TextInput
        testID="companion-native-profile-name"
        accessibilityLabel="Profile name"
        value={vm.name}
        onChangeText={actions.setName}
        style={styles.input}
        editable={!vm.busy}
      />
      <Text style={styles.label}>Gateway address</Text>
      <TextInput
        testID="companion-native-profile-url"
        accessibilityLabel="Gateway WebSocket URL"
        placeholder="ws://192.168.1.20:7777/ws"
        placeholderTextColor={colors.textMuted}
        value={vm.url}
        onChangeText={actions.setUrl}
        style={styles.input}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        editable={!vm.busy}
      />
      <Text style={styles.muted}>
        Same Wi-Fi: <Text style={styles.code}>ws://192.168.1.20:7777/ws</Text>
        {'\n'}Tailscale: <Text style={styles.code}>ws://my-macbook.example.ts.net:7777/ws</Text>
        {'\n'}Use <Text style={styles.code}>wss://</Text> if your gateway has a certificate.
      </Text>
      <Pressable
        testID="companion-connection-test"
        accessibilityRole="button"
        accessibilityState={{ disabled: test.testing || vm.busy }}
        style={[styles.secondaryButton, (test.testing || vm.busy) && styles.disabled]}
        disabled={test.testing || vm.busy}
        onPress={() => void test.run()}
      >
        <Text style={styles.secondaryButtonText}>
          {test.testing ? 'Testing…' : 'Test connection'}
        </Text>
      </Pressable>
      {test.report ? (
        <Text
          testID="companion-connection-test-result"
          accessibilityLiveRegion="polite"
          style={test.report.tone === 'ok' ? styles.success : styles.error}
        >
          {test.report.message}
        </Text>
      ) : null}
      <SignInFields vm={vm} actions={actions} />
      <Pressable
        testID="companion-native-profile-save"
        accessibilityRole="button"
        accessibilityState={{ disabled: vm.busy }}
        style={[styles.primaryButton, vm.busy && styles.disabled]}
        disabled={vm.busy}
        onPress={() => void actions.save()}
      >
        <Text style={styles.primaryButtonText}>{vm.busy ? 'Connecting…' : 'Save and connect'}</Text>
      </Pressable>
      {vm.error ? <Text style={styles.error}>{vm.error}</Text> : null}
    </View>
  );
}

function SignInFields({
  vm,
  actions,
}: {
  vm: Controller['viewModel'];
  actions: Controller['actions'];
}) {
  return (
    <>
      <Text style={styles.label}>Sign-in</Text>
      {vm.usernameShown ? (
        <TextInput
          testID="companion-native-profile-username"
          accessibilityLabel="Username"
          placeholder="Username"
          placeholderTextColor={colors.textMuted}
          value={vm.username}
          onChangeText={actions.setUsername}
          style={styles.input}
          autoCapitalize="none"
          autoCorrect={false}
          textContentType="username"
          editable={!vm.busy}
        />
      ) : null}
      <TextInput
        testID="companion-native-profile-secret"
        accessibilityLabel={SIGN_IN_FIELD_PLACEHOLDER}
        placeholder={SIGN_IN_FIELD_PLACEHOLDER}
        placeholderTextColor={colors.textMuted}
        value={vm.secret}
        onChangeText={actions.setSecret}
        style={styles.input}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        textContentType="password"
        editable={!vm.busy}
      />
      {vm.usernameShown ? null : (
        <Pressable
          testID="companion-native-profile-switch-user"
          accessibilityRole="button"
          onPress={actions.showUsername}
          disabled={vm.busy}
        >
          <Text style={styles.link}>Sign in as another user</Text>
        </Pressable>
      )}
    </>
  );
}
