import { Ionicons } from '@expo/vector-icons';
import { memo } from 'react';
import { Pressable, Text, View } from 'react-native';

import type { FleetDevice } from '@farmslot/protocol';

import { colors } from '../../../lib/theme';
import { deviceBadges, PLATFORM_LABELS, quarantineReason } from '../device-fleet-model';
import { deviceKind, deviceStateLabel, shortDeviceId } from '../device-list-model';
import { deviceStyles as styles, TONE_COLORS } from '../styles/device-styles';

import { DeviceButton } from './DeviceButton';

function deviceDetails(device: FleetDevice, showHost: boolean): string {
  const slots = device.slots.map(({ slotId }) => slotId).filter((id) => id !== device.name);
  return [
    deviceKind(device) === 'physical' ? 'Physical' : 'Simulator',
    PLATFORM_LABELS[device.platform],
    ...(showHost ? [device.machine] : []),
    ...(slots.length > 0 ? [slots.join(', ')] : []),
    ...(device.canonicalId === device.name ? [] : [shortDeviceId(device)]),
  ].join(' · ');
}

export const DeviceCard = memo(function DeviceCard({
  device,
  cleaning,
  onOpen,
  onRetryClean,
}: {
  device: FleetDevice;
  cleaning: boolean;
  /** Absent in the panel, where the device is already open and no host header names its host. */
  onOpen?: (id: string) => void;
  onRetryClean: (device: FleetDevice) => void;
}) {
  const quarantine = quarantineReason(device);
  const badges = deviceBadges(device);
  const physical = deviceKind(device) === 'physical';
  const dot = quarantine ? colors.statusFail : device.running ? colors.statusOk : colors.textMuted;
  return (
    <View style={[styles.card, quarantine ? styles.cardQuarantined : null]}>
      {/* Retry clean sits beside this press target, not in it, so screen readers reach both. */}
      <Pressable
        testID={`device-${device.id}`}
        accessibilityRole={onOpen ? 'button' : undefined}
        disabled={!onOpen}
        onPress={() => onOpen?.(device.id)}
        style={styles.cardPress}
      >
        <View style={styles.cardRow}>
          <Ionicons
            name={physical ? 'phone-portrait' : 'desktop-outline'}
            size={16}
            color={physical ? colors.accent : colors.textMuted}
          />
          <Text
            numberOfLines={1}
            style={[styles.cardName, !device.running && !quarantine && styles.cardNameOff]}
          >
            {device.name}
          </Text>
        </View>
        {/* State leads the line: the floating Co-Pilot button rests over the right edge. */}
        <View style={styles.cardRow}>
          <View style={[styles.dot, { backgroundColor: dot }]} />
          <Text numberOfLines={1} style={styles.cardDetails}>
            <Text style={styles.cardState}>{deviceStateLabel(device)}</Text>
            {` · ${deviceDetails(device, !onOpen)}`}
          </Text>
        </View>
        {badges.length > 0 ? (
          <View style={styles.pills}>
            {badges.map(({ label, tone }) => (
              <Text
                key={label}
                numberOfLines={1}
                style={[
                  styles.pill,
                  { color: TONE_COLORS[tone], backgroundColor: `${TONE_COLORS[tone]}1F` },
                ]}
              >
                {label}
              </Text>
            ))}
          </View>
        ) : null}
        {quarantine ? <Text style={styles.problem}>{quarantine}</Text> : null}
      </Pressable>
      {quarantine ? (
        <View style={styles.cardActions}>
          <DeviceButton
            testID={`device-retry-clean-${device.id}`}
            label={cleaning ? 'Cleaning…' : 'Retry clean'}
            disabled={cleaning}
            onPress={() => onRetryClean(device)}
          />
        </View>
      ) : null}
    </View>
  );
});
