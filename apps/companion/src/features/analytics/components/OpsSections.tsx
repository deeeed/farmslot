import React, { useMemo } from 'react';
import { Text, View } from 'react-native';

import {
  type AnalyticsOpsCard,
  analyticsOpsCards,
  type AnalyticsQueryResult,
} from '@farmslot/protocol';

import { analyticsStyles as styles } from '../styles/analytics.styles';

function OpsCard({ card }: { card: AnalyticsOpsCard }) {
  return (
    <View style={styles.card}>
      <Text style={styles.cardTitle}>{card.title}</Text>
      {card.kind === 'bars' ? (
        card.bars.map((bar) => (
          <View key={bar.label} accessible style={styles.opsBar}>
            <Text style={styles.usageTitle}>{bar.label}</Text>
            <View style={styles.track}>
              <View style={[styles.trackFill, styles.p90, { width: `${bar.p90 * 100}%` }]} />
              <View style={[styles.trackFill, styles.p50, { width: `${bar.p50 * 100}%` }]} />
            </View>
            <Text style={styles.muted}>{bar.text}</Text>
          </View>
        ))
      ) : (
        <>
          {card.summary ? (
            <Text style={styles.summary}>
              {card.summary
                .map(({ label, value }) => [label, value].filter(Boolean).join(' '))
                .join(' · ')}
            </Text>
          ) : null}
          {card.subtitle ? <Text style={styles.filterLabel}>{card.subtitle}</Text> : null}
          {card.counts.length === 0 && card.empty ? (
            <Text style={styles.muted}>{card.empty}</Text>
          ) : null}
          {card.counts.map(({ label, value }) => (
            <View key={label} accessible style={styles.countRow}>
              <Text style={[styles.countLabel, styles.grow]}>{label}</Text>
              <Text style={[styles.usageValue, card.tone === 'fail' && styles.errorText]}>
                {value}
              </Text>
            </View>
          ))}
        </>
      )}
    </View>
  );
}

export function OpsSections({ result }: { result: AnalyticsQueryResult }) {
  const cards = useMemo(() => analyticsOpsCards(result), [result]);
  const statuses = Object.entries(result.byStatus).map(([status, n]) => `${n} ${status}`);
  return (
    <>
      <Text testID="analytics-summary" style={styles.summary}>
        {[
          `${result.matchedRuns} runs match`,
          ...statuses,
          `${result.scannedRuns} runs read before filtering`,
          ...(result.parseFailures ? [`${result.parseFailures} unreadable`] : []),
        ].join(' · ')}
      </Text>
      {cards.map((card) => (
        <OpsCard key={card.title} card={card} />
      ))}
    </>
  );
}
