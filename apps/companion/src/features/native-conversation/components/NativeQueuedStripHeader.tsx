import { Pressable, Text, View } from 'react-native';

import { formatNativeQueuedHeader } from '@farmslot/protocol/native-session-models/queued-followups';

import { queuedStripStyles as styles } from './NativeQueuedFollowUpsStrip.styles';

/** The strip's count, with `Steer all` once two or more messages could go together. */
export function NativeQueuedStripHeader({
  total,
  steerable,
  disabled,
  onSteerAll,
}: {
  total: number;
  steerable: number;
  disabled: boolean;
  onSteerAll: () => void;
}) {
  return (
    <View testID="companion-native-queued-header" style={styles.queueHeader}>
      <Text style={styles.queueHeaderCount}>{formatNativeQueuedHeader(total)}</Text>
      {steerable >= 2 ? (
        <Pressable
          testID="companion-native-queued-steer-all"
          accessibilityRole="button"
          accessibilityLabel={`Steer all (${steerable})`}
          accessibilityHint="Interrupt current turn and send all queued messages together"
          accessibilityState={{ disabled }}
          disabled={disabled}
          style={[styles.steerButton, disabled && styles.disabled]}
          onPress={onSteerAll}
        >
          <Text style={styles.steerButtonText}>Steer all ({steerable})</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
