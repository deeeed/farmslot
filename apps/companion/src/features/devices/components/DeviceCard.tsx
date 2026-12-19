import { memo } from 'react';
import { Pressable, Text, View } from 'react-native';

import type { FleetDevice } from '@farmslot/protocol';

import {
  deviceBadges,
  holderLabel,
  PLATFORM_LABELS,
  quarantineReason,
} from '../device-fleet-model';
import { deviceStyles as styles, TONE_COLORS } from '../styles/device-styles';

import { DeviceButton } from './DeviceButton';

export const DeviceCard = memo(function DeviceCard({
  device,
  cleaning,
  onOpen,
  onRetryClean,
}: {
  device: FleetDevice;
  cleaning: boolean;
  /** Absent in the panel, where the device is already open. */
  onOpen?: (id: string) => void;
  onRetryClean: (device: FleetDevice) => void;
}) {
  const quarantine = quarantineReason(device);
  return (
    <Pressable
      testID={`device-${device.id}`}
      accessibilityRole={onOpen ? 'button' : undefined}
      disabled={!onOpen}
      onPress={() => onOpen?.(device.id)}
      style={[styles.card, !device.running && styles.stopped]}
    >
      <Text style={styles.text}>{device.name}</Text>
      <Text style={styles.muted}>
        {PLATFORM_LABELS[device.platform]} · {device.machine}
      </Text>
      <View style={styles.row}>
        {deviceBadges(device).map(({ label, tone }) => (
          <Text
            key={label}
            style={[styles.badge, { color: TONE_COLORS[tone], borderColor: TONE_COLORS[tone] }]}
          >
            {label}
          </Text>
        ))}
      </View>
      {device.lease ? <Text style={styles.muted}>Held by {holderLabel(device.lease)}</Text> : null}
      {quarantine ? (
        <>
          <Text style={styles.problem}>{quarantine}</Text>
          <View style={styles.row}>
            <DeviceButton
              testID={`device-retry-clean-${device.id}`}
              label={cleaning ? 'Cleaning…' : 'Retry clean'}
              disabled={cleaning}
              onPress={() => onRetryClean(device)}
            />
          </View>
        </>
      ) : null}
    </Pressable>
  );
});
