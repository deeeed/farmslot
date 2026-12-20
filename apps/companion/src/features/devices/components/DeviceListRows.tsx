import { Ionicons } from '@expo/vector-icons';
import { Text, View } from 'react-native';

import { ScalePressable } from '../../../components/ui/ScalePressable';
import { colors } from '../../../lib/theme';
import type { DeviceHostItem } from '../device-list-model';
import { deviceListStyles as styles } from '../styles/device-list-styles';
import { deviceStyles } from '../styles/device-styles';

export function DeviceHostHeader({
  item: { machine, problems, running, total, matches, collapsed, collapsible },
  onToggle,
}: {
  item: DeviceHostItem;
  onToggle: (machine: string) => void;
}) {
  const name = machine.machine;
  return (
    <View style={styles.host}>
      <ScalePressable
        testID={`device-host-${name}`}
        accessibilityRole={collapsible ? 'button' : 'header'}
        accessibilityState={collapsible ? { expanded: !collapsed } : undefined}
        disabled={!collapsible}
        haptic="selection"
        scaleTo={0.985}
        style={styles.hostRow}
        onPress={() => onToggle(name)}
      >
        {collapsible ? (
          <Ionicons
            name={collapsed ? 'chevron-forward' : 'chevron-down'}
            size={15}
            color={colors.textMuted}
          />
        ) : null}
        <Text numberOfLines={1} style={styles.hostName}>
          {name}
        </Text>
        {total > 0 ? (
          <Text style={styles.hostCount}>
            {matches === null
              ? `${running} running · ${total} total`
              : `${matches} of ${total} shown`}
          </Text>
        ) : null}
      </ScalePressable>
      {problems.map((problem) => (
        <Text key={problem} style={deviceStyles.problem}>
          {problem}
        </Text>
      ))}
      {total === 0 && problems.length === 0 ? (
        <Text style={deviceStyles.muted}>No devices on this host.</Text>
      ) : null}
    </View>
  );
}

export function ShutdownToggle({
  machine,
  count,
  expanded,
  onToggle,
}: {
  machine: string;
  count: number;
  expanded: boolean;
  onToggle: (machine: string) => void;
}) {
  return (
    <ScalePressable
      testID={`device-shutdown-${machine}`}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      haptic="selection"
      scaleTo={0.985}
      style={styles.shutdown}
      onPress={() => onToggle(machine)}
    >
      <Ionicons
        name={expanded ? 'chevron-down' : 'chevron-forward'}
        size={14}
        color={colors.textMuted}
      />
      <Text style={styles.shutdownText}>
        {expanded ? 'Hide' : 'Show'} {count} shutdown {count === 1 ? 'simulator' : 'simulators'}
      </Text>
    </ScalePressable>
  );
}
