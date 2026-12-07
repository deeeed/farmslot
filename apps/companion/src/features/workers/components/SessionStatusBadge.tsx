import React from 'react';
import { Text, View } from 'react-native';

import type { SessionStatusTone } from '../../../lib/sessions-screen';
import type { WatchlistStatusTone } from '../../../store/watchlist-model';
import { workerCardsStyles as styles } from '../styles/worker-cards.styles';
import { normalizeBadgeTone } from '../workers-list-model';

const BADGE_STYLE_BY_TONE = {
  ok: styles.statusBadgeOk,
  warn: styles.statusBadgeWarn,
  muted: styles.statusBadgeMuted,
} as const;

const TEXT_STYLE_BY_TONE = {
  ok: styles.statusTextOk,
  warn: styles.statusTextWarn,
  muted: styles.statusTextMuted,
} as const;

export const SessionStatusBadge = React.memo(function SessionStatusBadge({
  label,
  tone,
}: {
  label: string;
  tone: SessionStatusTone | WatchlistStatusTone;
}) {
  const normalized = normalizeBadgeTone(tone);
  return (
    <View style={[styles.statusBadge, BADGE_STYLE_BY_TONE[normalized]]}>
      <Text style={[styles.statusText, TEXT_STYLE_BY_TONE[normalized]]}>{label}</Text>
    </View>
  );
});
