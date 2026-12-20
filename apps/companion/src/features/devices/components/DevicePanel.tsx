import { useEffect, useRef, useState } from 'react';
import { Alert, ScrollView, type ScrollViewInstance, Text, TextInput, View } from 'react-native';

import {
  DEVICE_TIER_FIELD,
  deviceControlBlock,
  deviceStreamBlock,
  type FleetDevice,
} from '@farmslot/protocol';

import { colors } from '../../../lib/theme';
import { quarantineReason } from '../device-fleet-model';
import { deviceStyles as styles } from '../styles/device-styles';
import type { DevicesScreenModel } from '../use-devices-controller';

import { DeviceButton } from './DeviceButton';
import { DeviceCard } from './DeviceCard';
import { DeviceStage } from './DeviceStage';
import { DeviceTools } from './DeviceTools';

const TIERS = [
  { value: 'auto', label: 'Auto' },
  { value: '15', label: '15 FPS' },
  { value: '60', label: '60 FPS' },
] as const satisfies readonly {
  value: ReturnType<typeof DEVICE_TIER_FIELD.read>;
  label: string;
}[];
const DEFAULT_REASON = 'Manual check from Companion';

function ControlBar({
  screen: { control },
  device,
}: {
  screen: DevicesScreenModel;
  device: FleetDevice;
}) {
  const [reason, setReason] = useState('');
  const { session, busy, notice } = control;
  const blocked = session ? null : deviceControlBlock(device);
  const confirm = () =>
    Alert.alert(
      'Take control?',
      'A run using this device is stopped, and its device proofs need a full replay afterwards.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Take control',
          onPress: () => void control.takeOver(reason.trim() || DEFAULT_REASON),
        },
      ],
    );
  return (
    <>
      <View style={styles.row}>
        {session ? (
          <DeviceButton
            testID="device-release"
            label="Release control"
            primary
            disabled={busy}
            onPress={() => void control.release()}
          />
        ) : blocked ? (
          <Text testID="device-control-blocked" style={[styles.text, { flexShrink: 1 }]}>
            {blocked}
          </Text>
        ) : (
          <>
            <TextInput
              testID="device-control-reason"
              accessibilityLabel="Reason for taking control"
              placeholder={`Reason (${DEFAULT_REASON})`}
              placeholderTextColor={colors.textMuted}
              value={reason}
              onChangeText={setReason}
              style={styles.input}
            />
            <DeviceButton
              testID="device-take-control"
              label={busy ? 'Working…' : 'Take control'}
              primary
              disabled={busy}
              onPress={confirm}
            />
          </>
        )}
      </View>
      {session && session.inputCapability !== 'ready' ? (
        <Text style={styles.warn}>
          Touch is off: {session.inputDetail ?? `input is ${session.inputCapability}`}
        </Text>
      ) : null}
      {notice ? <Text style={styles.warn}>{notice}</Text> : null}
    </>
  );
}

export function DevicePanel({
  screen,
  device,
}: {
  screen: DevicesScreenModel;
  device: FleetDevice;
}) {
  const { state, control, video, actions } = screen;
  const snapshots = video.live.phase === 'snapshot';
  const unseen = deviceStreamBlock(device);
  // A drag on the live stage belongs to the device, so under control the panel fits the screen.
  const held = control.session !== null;
  const scroll = useRef<ScrollViewInstance>(null);
  useEffect(() => {
    // iOS keeps the old offset when the content shrinks.
    if (held) scroll.current?.scrollTo({ y: 0, animated: false });
  }, [held]);
  return (
    // The stage takes the spare height, so this scrolls only when large text or many pills need it.
    <ScrollView
      ref={scroll}
      testID="device-panel"
      style={styles.page}
      contentContainerStyle={held ? styles.panelHeld : styles.panel}
      alwaysBounceVertical={false}
      scrollEnabled={!held}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.bar}>
        <View style={styles.row}>
          <DeviceButton testID="device-back" label="All devices" onPress={actions.closeDevice} />
          {snapshots ? (
            <DeviceButton label="Retry live video" onPress={video.retryLive} />
          ) : (
            TIERS.map(({ value, label }) => (
              <DeviceButton
                key={value}
                label={label}
                primary={state.tierChoice === value}
                onPress={() => actions.setTier(value)}
              />
            ))
          )}
          <DeviceButton
            testID="device-tools-toggle"
            label="Tools"
            primary={state.toolsOpen}
            onPress={actions.toggleTools}
          />
        </View>
        {quarantineReason(device) ? (
          <DeviceCard
            device={device}
            cleaning={state.cleaningId === device.id}
            onRetryClean={actions.confirmRetryClean}
          />
        ) : (
          <Text style={styles.text}>
            {device.name} · {device.machine}
          </Text>
        )}
      </View>
      {!state.target ? (
        <Text style={[styles.warn, styles.message]}>
          No slot names this device, so there is nothing to stream or control it through.
        </Text>
      ) : !state.connected ? (
        <Text style={[styles.warn, styles.message]}>Reconnect to the gateway to see it live.</Text>
      ) : (
        <>
          {unseen ? (
            <Text testID="device-stream-blocked" style={[styles.text, styles.message]}>
              {unseen}
            </Text>
          ) : (
            <DeviceStage video={video} control={control} />
          )}
          <View style={styles.bar}>
            <ControlBar screen={screen} device={device} />
          </View>
          {state.toolsOpen ? (
            <DeviceTools device={device} control={control} painted={video.live.painted} />
          ) : null}
        </>
      )}
    </ScrollView>
  );
}
