import { useState } from 'react';
import { Image, ScrollView, Text, TextInput, View } from 'react-native';

import { deviceStreamBlock, type FleetDevice, isDeviceUnmanaged } from '@farmslot/protocol';

import { showConfirm } from '../../../lib/feedback';
import { colors } from '../../../lib/theme';
import type { PaintedFrame } from '../device-player-html';
import {
  DEVICE_TOOL_FORMS,
  type DeviceAction,
  deviceButtons,
  type DeviceToolButton,
  type DeviceToolForm,
  SCREENSHOT_BUTTON,
} from '../device-tools-model';
import { deviceStyles as styles } from '../styles/device-styles';
import type { DeviceControl } from '../use-device-control';

import { DeviceButton } from './DeviceButton';

function ToolForm({
  form,
  mustPin,
  disabled,
  onRun,
}: {
  form: DeviceToolForm;
  mustPin: boolean;
  disabled: boolean;
  onRun: (action: DeviceAction) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    try {
      onRun(form.build(values, mustPin));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  return (
    <View style={styles.row}>
      {form.fields.map(({ name, placeholder, maxLength }) => (
        <TextInput
          key={name}
          testID={`device-tool-${form.id}-${name}`}
          accessibilityLabel={placeholder}
          placeholder={placeholder}
          placeholderTextColor={colors.textMuted}
          maxLength={maxLength}
          value={values[name] ?? ''}
          onChangeText={(value) => setValues((current) => ({ ...current, [name]: value }))}
          autoCapitalize="none"
          autoCorrect={false}
          style={styles.input}
        />
      ))}
      <DeviceButton label={form.label} disabled={disabled} onPress={submit} />
      {error ? <Text style={styles.problem}>{error}</Text> : null}
    </View>
  );
}

export function DeviceTools({
  device,
  control,
  painted,
}: {
  device: FleetDevice;
  control: DeviceControl;
  painted: PaintedFrame | undefined;
}) {
  const [formId, setFormId] = useState<string | null>(null);
  const form = DEVICE_TOOL_FORMS.find(({ id }) => id === formId);
  const disabled = control.busy || !control.session;
  const run = (action: DeviceAction) => void control.runTool(action, painted);
  const press = ({ label, confirm, run: action }: DeviceToolButton) =>
    confirm
      ? showConfirm(label, confirm, [
          { text: 'Cancel', style: 'cancel' },
          { text: label, style: 'destructive', onPress: () => run(action) },
        ])
      : run(action);
  return (
    <ScrollView
      testID="device-tools"
      nestedScrollEnabled
      style={styles.tools}
      contentContainerStyle={styles.bar}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.row}>
        <DeviceButton
          label={SCREENSHOT_BUTTON.label}
          disabled={control.busy || deviceStreamBlock(device) !== null}
          onPress={() => press(SCREENSHOT_BUTTON)}
        />
        {deviceButtons(device.platform).map((button) => (
          <DeviceButton
            key={button.label}
            label={button.label}
            disabled={disabled}
            onPress={() => press(button)}
          />
        ))}
        {DEVICE_TOOL_FORMS.map(({ id, label }) => (
          <DeviceButton
            key={id}
            label={`${label}…`}
            primary={id === formId}
            disabled={disabled}
            onPress={() => setFormId(id === formId ? null : id)}
          />
        ))}
      </View>
      {form ? (
        <ToolForm
          key={form.id}
          form={form}
          mustPin={Boolean(device.shared) || isDeviceUnmanaged(device)}
          disabled={disabled}
          onRun={run}
        />
      ) : null}
      {control.image ? (
        <>
          <Image
            accessibilityLabel="Device screenshot"
            resizeMode="contain"
            source={{ uri: `data:image/png;base64,${control.image.data}` }}
            style={{ aspectRatio: control.image.width / control.image.height, width: '100%' }}
          />
          <DeviceButton label="Close screenshot" onPress={control.closeImage} />
        </>
      ) : null}
    </ScrollView>
  );
}
