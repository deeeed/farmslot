import { useMemo } from 'react';
import { Pressable, Text, View } from 'react-native';

import type { Run } from '@farmslot/protocol';
import { runCostSummaryForRun } from '@farmslot/review-dispatch';

import { useViewToggle } from '../../../components/view-state';
import { styles } from '../styles/review-history.styles';

/** The run's cost on one line; coverage and the per-phase pricing open on demand. */
export function RunCostCard({ run }: { run: Run }) {
  const cost = useMemo(() => runCostSummaryForRun(run), [run]);
  const [open, setOpen] = useViewToggle('run-cost');
  if (!cost) return null;
  return (
    <View style={styles.section} testID="run-cost">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={styles.costSummary}
        testID="run-cost-toggle"
      >
        <Text style={styles.expand}>{open ? '⌄' : '›'}</Text>
        <View style={styles.grow}>
          <Text style={styles.title}>{cost.subtotal}</Text>
          {cost.chainTotal ? <Text style={styles.meta}>{cost.chainTotal}</Text> : null}
          {cost.liveBadge && cost.liveBadge !== cost.subtotal ? (
            <Text style={styles.meta}>{cost.liveBadge}</Text>
          ) : null}
        </View>
      </Pressable>
      {cost.liveUnavailable ? <Text style={styles.meta}>{cost.liveUnavailable}</Text> : null}
      {open ? (
        <View testID="run-cost-breakdown">
          <Text style={styles.meta}>{cost.coverage}</Text>
          {cost.estimate ? <Text style={styles.meta}>{cost.estimate}</Text> : null}
          {cost.phases.map(({ phase, label, detail }) => (
            <Text key={phase} style={styles.meta}>
              {phase} · {label}
              {detail ? ' · ' + detail : ''}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}
