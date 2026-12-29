import { StyleSheet, Text, View } from 'react-native';

import type { QueueItem } from '@farmslot/protocol';
import { flowColor, flowLabel, runnerColor } from '@farmslot/theme';

import { colors } from '../../../lib/theme';
import { runCardStyles } from '../styles/run-card.styles';

import { engineBadgeView, queueSlotChip } from './run-badge-model';

/** One tinted pill, as run cards and queue cards show their flow, runner, slot and status. */
export function TintedBadge({
  text,
  color,
  label,
  testID,
}: {
  text: string;
  color: string;
  label?: string;
  testID?: string;
}) {
  return (
    <View
      testID={testID}
      accessibilityLabel={label}
      style={[runCardStyles.flowBadge, styles.badge, { backgroundColor: color + '30' }]}
    >
      <Text numberOfLines={1} style={[runCardStyles.badgeText, { color }]}>
        {text}
      </Text>
    </View>
  );
}

export function FlowBadge({ flow }: { flow: string }) {
  const known = flowLabel(flow);
  return (
    <TintedBadge
      text={known === '???' ? flow : known}
      color={flowColor(flow)}
      label={`Flow ${flow}`}
    />
  );
}

/** Runner with its model, and the effort beside them when it is not the default. */
export function EngineBadge(engine: {
  runner?: string | null;
  model?: string | null;
  effort?: string | null;
}) {
  const view = engineBadgeView(engine);
  if (!view) return null;
  const color = runnerColor(view.runner) ?? colors.textMuted;
  return (
    <>
      <TintedBadge text={view.text} color={color} label={view.label} />
      {view.effort ? (
        <TintedBadge
          text={view.effort}
          color={colors.textSecondary}
          label={`Effort ${view.effort}`}
        />
      ) : null}
    </>
  );
}

export function QueueSlotBadge({ item }: { item: Pick<QueueItem, 'slotId' | 'allowedSlots'> }) {
  const chip = queueSlotChip(item);
  return <TintedBadge text={chip.text} color={colors.textSecondary} label={chip.label} />;
}

const styles = StyleSheet.create({
  badge: { flexShrink: 1, maxWidth: '100%' },
});
