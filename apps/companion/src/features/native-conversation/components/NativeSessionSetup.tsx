import { useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';

import { VoiceTextInput } from '../../../components/VoiceTextInput';
import { ReviewDispatchPicker } from '../../review-dispatch/ReviewDispatchPicker';
import { nativeStyles as styles } from '../styles/native-conversation.styles';
import type { useNativeSessionSetup } from '../use-native-session-setup';

import { NativeLaunchOptions, type NativeLaunchOptionsValue } from './NativeLaunchOptions';
import { NativeProfilePicker } from './NativeProfilePicker';

type Setup = ReturnType<typeof useNativeSessionSetup>;
type InteractionMode = Setup['viewModel']['mode'];

/** Only a runner with more than one mode offers a choice. */
function InteractionModePicker({
  modes,
  value,
  disabled,
  onChange,
}: {
  modes: readonly InteractionMode[];
  value: InteractionMode;
  disabled: boolean;
  onChange: (mode: InteractionMode) => void;
}) {
  if (modes.length < 2) return null;
  return (
    <View style={styles.row}>
      {modes.map((mode) => (
        <Pressable
          key={mode}
          accessibilityRole="button"
          accessibilityState={{ selected: mode === value }}
          testID={`companion-native-mode-${mode}`}
          style={styles.button}
          disabled={disabled}
          onPress={() => onChange(mode)}
        >
          <Text style={styles.buttonText}>
            {mode === value ? '✓ ' : ''}
            {mode === 'plan' ? 'Plan' : 'Default'}
          </Text>
        </Pressable>
      ))}
    </View>
  );
}

export function NativeSessionSetup({
  viewModel: vm,
  actions,
  onCreate,
  initialPrompt = '',
}: {
  viewModel: Setup['viewModel'];
  actions: Omit<Setup['actions'], 'create'>;
  onCreate: (prompt: string, options: NativeLaunchOptionsValue) => void;
  initialPrompt?: string;
}) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [options, setOptions] = useState<NativeLaunchOptionsValue>({ observableWork: false });
  const [choosingWorkspace, setChoosingWorkspace] = useState(false);
  const runner = vm.catalog?.runners.find((item) => item.runner === vm.runner);
  const selectedWorkspace = vm.choices.find((choice) => choice.key === vm.contextKey);
  return (
    <View testID="companion-native-setup" style={styles.card}>
      <Text style={styles.heading}>What would you like to work on?</Text>
      <VoiceTextInput
        testID="companion-native-prompt"
        accessibilityLabel="First message"
        style={[styles.input, { minHeight: 160, textAlignVertical: 'top' }]}
        multiline
        value={prompt}
        onChangeText={setPrompt}
        editable={!vm.controlsDisabled}
      />
      <Text style={styles.muted}>Workspace</Text>
      {selectedWorkspace ? (
        <View testID="companion-native-selected-workspace">
          <Text style={styles.text}>
            {selectedWorkspace.label} · {selectedWorkspace.executionNodeId ?? 'local'}
          </Text>
          <Text style={styles.muted}>{selectedWorkspace.cwd}</Text>
        </View>
      ) : null}
      <Pressable
        testID="companion-native-workspace-choose"
        accessibilityRole="button"
        accessibilityState={{ expanded: choosingWorkspace }}
        style={styles.button}
        disabled={vm.controlsDisabled}
        onPress={() => setChoosingWorkspace((value) => !value)}
      >
        <Text style={styles.buttonText}>
          {choosingWorkspace ? 'Hide workspaces' : 'Change workspace'}
        </Text>
      </Pressable>
      {vm.contextUnavailable ? (
        <Text style={styles.error}>
          The selected workspace is unavailable. Choose another workspace.
        </Text>
      ) : null}
      {choosingWorkspace
        ? vm.choices.map((context, index) => (
            <Pressable
              key={`${context.executionNodeId}:${context.cwd}`}
              testID={`companion-native-context-${index}`}
              accessibilityRole="button"
              accessibilityState={{ selected: context.key === vm.contextKey }}
              style={styles.button}
              disabled={vm.controlsDisabled || !!context.unavailableReason}
              onPress={() => {
                actions.selectChoice(context.key);
                setChoosingWorkspace(false);
              }}
            >
              <Text style={styles.buttonText}>
                {context.key === vm.contextKey ? '✓ ' : ''}
                {context.label} · {context.executionNodeId ?? 'local'}
              </Text>
              <Text style={styles.muted}>{context.unavailableReason ?? context.cwd}</Text>
            </Pressable>
          ))
        : null}
      {vm.custom ? (
        <TextInput
          testID="companion-native-cwd"
          style={styles.input}
          value={vm.customCwd}
          onChangeText={actions.selectCustomCwd}
          editable={!vm.controlsDisabled}
          autoCapitalize="none"
        />
      ) : null}
      {vm.executionPicker ? (
        <ReviewDispatchPicker
          model={vm.executionPicker}
          review={false}
          discover={false}
          disabled={vm.controlsDisabled}
          testID="companion-native-execution"
          onChange={() => {
            const selection = vm.executionPicker?.selection;
            if (!selection) return;
            actions.selectRunner(selection.runner);
            actions.selectModel(selection.model ?? '');
            actions.selectEffort(selection.effort ?? null);
          }}
        />
      ) : null}
      <NativeProfilePicker
        viewModel={vm.profiles}
        actions={actions.profiles}
        disabled={vm.controlsDisabled}
      />
      <InteractionModePicker
        modes={runner?.modes ?? []}
        value={vm.mode}
        disabled={vm.controlsDisabled}
        onChange={actions.selectMode}
      />
      <NativeLaunchOptions
        value={options}
        catalog={vm.catalog}
        disabled={vm.controlsDisabled}
        onChange={setOptions}
      />
      {!vm.loading && !vm.choices.length ? (
        <Text style={styles.muted}>No workspaces are available for this account.</Text>
      ) : null}
      <View style={styles.row}>
        <Pressable
          testID="companion-native-create"
          accessibilityRole="button"
          accessibilityState={{ disabled: !vm.canCreate || !prompt.trim() }}
          style={styles.button}
          disabled={!vm.canCreate || !prompt.trim()}
          onPress={() => onCreate(prompt.trim(), options)}
        >
          <Text style={styles.buttonText}>{vm.creating ? 'Starting…' : 'Start conversation'}</Text>
        </Pressable>
        {vm.catalogError ? (
          <Pressable
            testID="companion-native-catalog-refresh"
            accessibilityRole="button"
            style={styles.button}
            disabled={vm.creating}
            onPress={actions.refresh}
          >
            <Text style={styles.buttonText}>
              {vm.loading ? 'Loading…' : 'Retry reading workspaces'}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
