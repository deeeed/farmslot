import React from 'react';
import { Text, View } from 'react-native';

import { type NeedsCallItem, waitAgeLabel } from '@farmslot/review-dispatch';

import { useSharedClock } from '../../../hooks/useSharedClock';
import { decisionOpenLabel } from '../../../lib/decision-card-model';
import { homeStyles as styles } from '../styles/progress-home.styles';

import { HomeButton } from './HomeButton';
import { HomeSection } from './HomeSection';

const SHOWN = 6;
const TICK_MS = 30_000;

function openLabel(item: NeedsCallItem): string {
  if (item.kind === 'decision') return decisionOpenLabel(item.decision);
  return item.kind === 'session' ? 'Open chat →' : 'Open run →';
}

function NeedsCallCard({
  item,
  now,
  onOpen,
}: {
  item: NeedsCallItem;
  now: number;
  onOpen: () => void;
}) {
  const age = waitAgeLabel(item.sinceMs, now);
  const decision = item.kind === 'decision' ? item.decision : undefined;
  return (
    <View testID={`home-call-${item.key}`} style={[styles.card, styles.callCard]}>
      <View style={styles.row}>
        <Text style={[styles.kind, styles.grow]} numberOfLines={1}>
          {item.kindLabel}
          {age ? ` · waiting ${age}` : ''}
        </Text>
        <Text style={styles.muted} numberOfLines={1}>
          {item.place}
        </Text>
      </View>
      <Text style={styles.title}>{item.title}</Text>
      {decision?.description ? (
        <Text style={styles.text} numberOfLines={3}>
          {decision.description}
        </Text>
      ) : null}
      <HomeButton
        testID={`home-call-open-${item.key}`}
        label={openLabel(item)}
        tone="primary"
        onPress={onOpen}
      />
    </View>
  );
}

/** What waits on a person now, longest wait first, each opened on the screen that answers it. */
export const NeedsCallSection = React.memo(function NeedsCallSection({
  items,
  loaded,
  onOpen,
  onOpenAll,
}: {
  items: readonly NeedsCallItem[];
  loaded: boolean;
  onOpen: (item: NeedsCallItem) => void;
  onOpenAll: () => void;
}) {
  const now = useSharedClock(TICK_MS, items.length > 0);
  const known = loaded || items.length > 0;
  return (
    <HomeSection
      title="Needs your call"
      count={known ? items.length : undefined}
      testID="home-needs-call"
    >
      {items.slice(0, SHOWN).map((item) => (
        <NeedsCallCard key={item.key} item={item} now={now} onOpen={() => onOpen(item)} />
      ))}
      {items.length ? null : (
        <Text style={styles.muted}>{known ? 'Nothing waits on you.' : 'Reading decisions…'}</Text>
      )}
      {items.length > SHOWN ? (
        <HomeButton
          testID="home-call-all"
          label={`${items.length - SHOWN} more in Inbox`}
          tone="quiet"
          onPress={onOpenAll}
        />
      ) : null}
    </HomeSection>
  );
});
