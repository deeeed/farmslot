import React, { useState } from 'react';
import { Text, View } from 'react-native';

import type { PendingDecision } from '@farmslot/protocol';
import {
  decisionAnswersInPlace,
  type NeedsCallItem,
  waitAgeLabel,
} from '@farmslot/review-dispatch';

import { useSharedClock } from '../../../hooks/useSharedClock';
import { showConfirm } from '../../../lib/feedback';
import { answerDecision } from '../decision-answer';
import { messageOf } from '../home-connection';
import { homeStyles as styles } from '../styles/progress-home.styles';

import { HomeButton } from './HomeButton';
import { HomeSection } from './HomeSection';

const SHOWN = 6;
const TICK_MS = 30_000;

const OPEN_LABEL = {
  session: 'Open chat',
  decision: 'Open decision',
  run: 'Open run',
} as const;

function useAnswers() {
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const send = async (decision: PendingDecision, actionId: string) => {
    const { id } = decision;
    setSending((ids) => new Set([...ids, id]));
    setErrors((all) => ({ ...all, [id]: '' }));
    try {
      await answerDecision(decision, actionId);
    } catch (error) {
      setErrors((all) => ({ ...all, [id]: messageOf(error) }));
    } finally {
      setSending((ids) => new Set([...ids].filter((other) => other !== id)));
    }
  };
  return { sending, errors, send };
}

function NeedsCallCard({
  item,
  now,
  sending,
  error,
  actable,
  onOpen,
  onAnswer,
}: {
  item: NeedsCallItem;
  now: number;
  sending: boolean;
  error?: string;
  actable: boolean;
  onOpen: () => void;
  onAnswer: (decision: PendingDecision, actionId: string) => void;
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
      {decision && decisionAnswersInPlace(decision) ? (
        <View style={styles.stack}>
          {decision.actions.map((action) => (
            <HomeButton
              key={action.id}
              testID={`home-call-action-${decision.id}-${action.id}`}
              label={action.label}
              tone={
                action.style === 'primary' || action.style === 'danger' ? action.style : 'plain'
              }
              disabled={sending || !actable}
              onPress={() =>
                showConfirm(`${action.label}?`, action.description || decision.title, [
                  { text: 'Cancel', style: 'cancel' },
                  {
                    text: action.label,
                    style: action.style === 'danger' ? 'destructive' : 'default',
                    onPress: () => onAnswer(decision, action.id),
                  },
                ])
              }
            />
          ))}
          <HomeButton
            testID={`home-call-open-${item.key}`}
            label="See details"
            tone="quiet"
            onPress={onOpen}
          />
        </View>
      ) : (
        <HomeButton
          testID={`home-call-open-${item.key}`}
          label={OPEN_LABEL[item.kind]}
          tone="primary"
          onPress={onOpen}
        />
      )}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

/** What waits on a person now, longest wait first, with the plain decisions answered in place. */
export const NeedsCallSection = React.memo(function NeedsCallSection({
  items,
  loaded,
  actable,
  onOpen,
  onOpenAll,
}: {
  items: readonly NeedsCallItem[];
  loaded: boolean;
  /** False while the inbox is not current, so an answer never lands on a stale card. */
  actable: boolean;
  onOpen: (item: NeedsCallItem) => void;
  onOpenAll: () => void;
}) {
  const now = useSharedClock(TICK_MS, items.length > 0);
  const { sending, errors, send } = useAnswers();
  const known = loaded || items.length > 0;
  return (
    <HomeSection
      title="Needs your call"
      count={known ? items.length : undefined}
      testID="home-needs-call"
    >
      {items.slice(0, SHOWN).map((item) => {
        const id = item.kind === 'decision' ? item.decision.id : '';
        return (
          <NeedsCallCard
            key={item.key}
            item={item}
            now={now}
            sending={sending.has(id)}
            error={errors[id]}
            actable={actable}
            onOpen={() => onOpen(item)}
            onAnswer={(decision, actionId) => void send(decision, actionId)}
          />
        );
      })}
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
