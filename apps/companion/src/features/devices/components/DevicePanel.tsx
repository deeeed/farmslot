import { useCallback, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';

import {
  canBootSimulator,
  DEVICE_TIER_FIELD,
  deviceControlBlock,
  deviceNeedsTakeOverConsent,
  deviceStreamBlock,
  type FleetDevice,
  isDeviceUnmanaged,
  isSimulatorOff,
  UNMANAGED_DEVICE_NOTICE,
} from '@farmslot/protocol';

import { VoiceTextInput } from '../../../components/VoiceTextInput';
import { showConfirm } from '../../../lib/feedback';
import { quarantineReason } from '../device-fleet-model';
import { deviceStyles as styles } from '../styles/device-styles';
import { BOOT_SIMULATOR } from '../use-device-control';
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
const BOOT_REASON = 'Boot from Companion';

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
  const asks = control.inUse || deviceNeedsTakeOverConsent(device);
  const take = () => {
    if (!asks) {
      void control.takeOver(DEFAULT_REASON, false);
      return;
    }
    showConfirm(
      'Take control?',
      'A run using this device is stopped, and its device proofs need a full replay afterwards.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Take control',
          onPress: () => void control.takeOver(reason.trim() || DEFAULT_REASON, true),
        },
      ],
    );
  };
  return (
    <>
      <View style={styles.row}>
        {session ? (
          <>
            {isSimulatorOff(device) ? (
              <DeviceButton
                testID="device-boot"
                label={busy ? 'Working…' : 'Boot simulator'}
                primary
                disabled={busy}
                onPress={() => void control.runTool(BOOT_SIMULATOR, undefined)}
              />
            ) : null}
            <DeviceButton
              testID="device-release"
              label="Release control"
              primary
              disabled={busy}
              onPress={() => void control.release()}
            />
          </>
        ) : blocked ? (
          <Text testID="device-control-blocked" style={[styles.text, { flexShrink: 1 }]}>
            {blocked}
          </Text>
        ) : (
          <>
            {asks ? (
              <VoiceTextInput
                voiceField={`device:${device.id}:reason`}
                containerStyle={{ flex: 1 }}
                testID="device-control-reason"
                accessibilityLabel="Reason for taking control"
                placeholder={`Reason (${DEFAULT_REASON})`}
                value={reason}
                onChangeText={setReason}
                style={styles.input}
              />
            ) : null}
            {canBootSimulator(device) && !control.inUse ? (
              <DeviceButton
                testID="device-boot"
                label={busy ? 'Working…' : 'Boot simulator'}
                primary
                disabled={busy}
                onPress={() => void control.takeOver(BOOT_REASON, false, true)}
              />
            ) : (
              <DeviceButton
                testID="device-take-control"
                label={busy ? 'Working…' : 'Take control'}
                primary
                disabled={busy}
                onPress={take}
              />
            )}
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
  // Without a picture there is no quality to choose, and nothing to use the tools on.
  const streams = Boolean(state.target) && state.connected && unseen === null;
  const slotIds = [...new Set(device.slots.map(({ slotId }) => slotId))];
  // A drag on the live stage belongs to the device, so the panel holds still until it ends.
  const [touching, setTouching] = useState(false);
  const { setTouching: tellVideo } = video;
  const onTouching = useCallback(
    (down: boolean) => {
      setTouching(down);
      tellVideo(down);
    },
    [tellVideo],
  );
  return (
    // The stage takes the spare height, so this scrolls only when large text or many pills need it.
    <ScrollView
      testID="device-panel"
      style={styles.page}
      contentContainerStyle={styles.panel}
      alwaysBounceVertical={false}
      scrollEnabled={!touching}
      keyboardShouldPersistTaps="handled"
    >
      <View style={styles.bar}>
        <View style={styles.row}>
          <DeviceButton testID="device-back" label="All devices" onPress={actions.closeDevice} />
          {!streams ? null : snapshots ? (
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
          {streams ? (
            <DeviceButton
              testID="device-tools-toggle"
              label="Tools"
              primary={state.toolsOpen}
              onPress={actions.toggleTools}
            />
          ) : null}
        </View>
        {quarantineReason(device) ? (
          <DeviceCard
            device={device}
            cleaning={state.cleaningId === device.id}
            onRetryClean={actions.confirmRetryClean}
          />
        ) : (
          <Text style={styles.text}>{[device.name, device.machine, ...slotIds].join(' · ')}</Text>
        )}
        {isDeviceUnmanaged(device) ? (
          <Text testID="device-unmanaged" style={styles.text}>
            {UNMANAGED_DEVICE_NOTICE}
          </Text>
        ) : null}
      </View>
      {!state.target ? (
        <Text style={[styles.warn, styles.message]}>
          {unseen ?? 'No slot uses this device, and it has no address to use yet.'}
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
            <DeviceStage video={video} control={control} onTouching={onTouching} />
          )}
          <View style={styles.bar}>
            <ControlBar screen={screen} device={device} />
          </View>
          {streams && state.toolsOpen ? (
            <DeviceTools device={device} control={control} painted={video.inputFrame} />
          ) : null}
        </>
      )}
    </ScrollView>
  );
}
