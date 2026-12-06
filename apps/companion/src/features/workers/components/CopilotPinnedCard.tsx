import React from 'react';
import { Pressable, Text, View } from 'react-native';

import type { CopilotCardModel } from '../../../lib/sessions-screen';
import { workerCardsStyles as styles } from '../styles/worker-cards.styles';

import { SessionStatusBadge } from './SessionStatusBadge';

export const CopilotPinnedCard = React.memo(function CopilotPinnedCard({
  card,
  onPress,
}: {
  card: CopilotCardModel;
  onPress: () => void;
}) {
  return (
    <Pressable
      testID="sessions-copilot-card"
      style={[styles.copilotCard, card.active && styles.copilotCardActive]}
      onPress={onPress}
    >
      <View style={styles.workerTopRow}>
        <Text style={styles.workerTitle} numberOfLines={1}>
          ✦ {card.title}
        </Text>
        <View style={styles.pinnedBadge}>
          <Text style={styles.pinnedBadgeText}>pinned</Text>
        </View>
        <SessionStatusBadge label={card.statusLabel} tone={card.statusTone} />
      </View>
      {card.modelLine ? (
        <Text style={styles.workerRef} numberOfLines={1}>
          {card.modelLine}
        </Text>
      ) : null}
      {card.statusLine ? (
        <Text style={styles.workerStatus} numberOfLines={2}>
          {card.statusLine}
        </Text>
      ) : null}
    </Pressable>
  );
});
