import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { Pressable, Text, View } from 'react-native';

import { BILLING_COLORS } from '@farmslot/theme';

import { useViewToggle } from '../../../components/view-state';
import { colors } from '../../../lib/theme';
import type { AnalyticsUsageRow } from '../analytics-screen-model';
import { analyticsStyles as styles } from '../styles/analytics.styles';

const COLLAPSED_ROWS = 5;

function UsageRow({
  row,
  testID,
  onPress,
}: {
  row: AnalyticsUsageRow;
  testID: string;
  onPress?: () => void;
}) {
  const color = row.billing ? BILLING_COLORS[row.billing] : colors.accent;
  return (
    <Pressable
      testID={testID}
      accessibilityRole={onPress ? 'button' : undefined}
      accessibilityLabel={[row.title, row.value, row.billed, row.detail].filter(Boolean).join(', ')}
      disabled={!onPress}
      style={styles.usageRow}
      onPress={onPress}
    >
      <View style={styles.usageHead}>
        <Text style={[styles.usageTitle, styles.grow]} numberOfLines={1}>
          {row.title}
        </Text>
        <Text style={styles.usageValue}>{row.value}</Text>
        {onPress ? <Ionicons name="chevron-forward" size={14} color={colors.textMuted} /> : null}
      </View>
      <View style={styles.track}>
        <View
          style={[styles.trackFill, { width: `${row.share * 100}%`, backgroundColor: color }]}
        />
      </View>
      <View style={styles.usageHead}>
        <Text style={[styles.muted, styles.grow]}>{row.detail}</Text>
        {row.billed ? <Text style={styles.muted}>{row.billed}</Text> : null}
      </View>
    </Pressable>
  );
}

/** A card of usage rows, folded to the most valuable few. */
export function UsageCard<T extends AnalyticsUsageRow>({
  id,
  title,
  rows,
  empty = 'Nothing recorded in this range.',
  pressFor,
}: {
  id: string;
  title: string;
  rows: readonly T[];
  empty?: string;
  pressFor?: (row: T) => (() => void) | undefined;
}) {
  const [expanded, setExpanded] = useViewToggle(`analytics-${id}`);
  const shown = expanded ? rows : rows.slice(0, COLLAPSED_ROWS);
  return (
    <View testID={`analytics-card-${id}`} style={styles.card}>
      <Text style={styles.cardTitle}>{title}</Text>
      {rows.length === 0 ? <Text style={styles.muted}>{empty}</Text> : null}
      {shown.map((row) => (
        <UsageRow
          key={row.key}
          row={row}
          testID={`analytics-${id}-row-${row.key}`}
          onPress={pressFor?.(row)}
        />
      ))}
      {rows.length > COLLAPSED_ROWS ? (
        <Pressable
          testID={`analytics-${id}-toggle`}
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          hitSlop={10}
          onPress={() => setExpanded(!expanded)}
        >
          <Text style={styles.link}>{expanded ? 'Show fewer' : `Show all ${rows.length}`}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
