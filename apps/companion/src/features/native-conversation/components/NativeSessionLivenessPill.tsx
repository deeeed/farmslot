import { memo } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import {
  deriveNativeSessionLivenessFromSummary,
  type NativeSessionInfo,
  type NativeSessionLivenessSummary,
  type NativeSessionLivenessTone,
} from '@farmslot/protocol';

import { useSharedClock } from '../../../hooks/useSharedClock';
import { colors, fonts, spacing, tabularNums } from '../../../lib/theme';

const LIVENESS_TICK_MS = 10_000;

export interface NativeSessionLivenessPillProps {
  state: NativeSessionInfo['state'];
  summary: NativeSessionLivenessSummary | null;
  ticking?: boolean;
}

const TONE_COLORS: Record<NativeSessionLivenessTone, string> = {
  live: colors.statusOk,
  tool: colors.lifecycleCustom,
  quiet: colors.statusWarn,
  stale: colors.statusFail,
  idle: colors.textMuted,
};

/**
 * Compact header pill showing real-time session liveness or staleness.
 * Subscribes to the shared 10s app clock locally so the conversation screen does not re-render.
 */
export const NativeSessionLivenessPill = memo(function NativeSessionLivenessPill({
  state,
  summary,
  ticking = true,
}: NativeSessionLivenessPillProps) {
  const nowMs = useSharedClock(LIVENESS_TICK_MS, ticking && Boolean(summary));
  const liveness = deriveNativeSessionLivenessFromSummary({ state, summary, nowMs });
  if (!liveness) return null;

  const toneColor = TONE_COLORS[liveness.tone];
  return (
    <View
      testID="native-conversation-liveness"
      accessible
      accessibilityRole="text"
      accessibilityLabel={liveness.detail}
      style={[
        pillStyles.pill,
        liveness.tone === 'live' && pillStyles.pillLive,
        liveness.tone === 'tool' && pillStyles.pillTool,
        liveness.tone === 'quiet' && pillStyles.pillQuiet,
        liveness.tone === 'stale' && pillStyles.pillStale,
      ]}
    >
      <View style={[pillStyles.dot, { backgroundColor: toneColor }]} />
      <Text numberOfLines={1} ellipsizeMode="tail" style={[pillStyles.label, { color: toneColor }]}>
        {liveness.label}
      </Text>
    </View>
  );
});

const pillStyles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: colors.borderSubtle,
    backgroundColor: colors.bgCard,
    minHeight: 24,
    maxWidth: '100%',
  },
  pillLive: {
    borderColor: colors.statusOk + '66',
    backgroundColor: colors.statusOk + '1a',
  },
  pillTool: {
    borderColor: colors.lifecycleCustom + '77',
    backgroundColor: colors.lifecycleCustom + '1a',
  },
  pillQuiet: {
    borderColor: colors.statusWarn + '66',
    backgroundColor: colors.statusWarn + '1a',
  },
  pillStale: {
    borderColor: colors.statusFail + '88',
    backgroundColor: colors.statusFail + '22',
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  label: {
    ...tabularNums,
    fontSize: fonts.sizeXs,
    fontWeight: '700',
    flexShrink: 1,
  },
});
