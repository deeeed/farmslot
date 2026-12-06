import { useRouter } from 'expo-router';
import React, { useCallback, useMemo } from 'react';
import { Pressable, Text, View } from 'react-native';

import type { RunListRow } from '@farmslot/protocol';

import {
  type RunEvidenceSignal,
  runEvidenceSignalRouteTarget,
  summarizeRunEvidenceSignals,
} from '../../../lib/run-evidence-signals';
import { familySectionRouteContextParams } from '../../../lib/workspace-navigation';
import { runCardStyles as styles } from '../styles/run-card.styles';

export const RunEvidenceSignals = React.memo(function RunEvidenceSignals({
  run,
  compact = false,
}: {
  run: RunListRow;
  compact?: boolean;
}) {
  const router = useRouter();
  const signals = useMemo(() => summarizeRunEvidenceSignals(run), [run]);

  const openSignal = useCallback(
    (signal: RunEvidenceSignal) => {
      const target = runEvidenceSignalRouteTarget(signal);
      router.push({
        pathname: '/family/[familyId]',
        params: {
          familyId: run.familyId,
          project: run.project,
          runId: run.id,
          ...familySectionRouteContextParams(target.section),
          ...target,
        },
      });
    },
    [router, run.familyId, run.id, run.project],
  );

  if (signals.length === 0) return null;

  return (
    <View style={[styles.evidenceSignalRow, compact && styles.evidenceSignalRowCompact]}>
      <Text style={styles.evidenceSignalEyebrow}>Review signals</Text>
      {signals.map((signal) => (
        <Pressable
          key={signal.kind}
          accessibilityLabel={signal.title}
          style={[
            styles.evidenceSignalChip,
            signal.kind === 'video' ? styles.videoSignalChip : styles.compareSignalChip,
          ]}
          onPress={() => openSignal(signal)}
        >
          <Text
            style={[
              styles.evidenceSignalText,
              signal.kind === 'video' ? styles.videoSignalText : styles.compareSignalText,
            ]}
          >
            {signal.label}
          </Text>
        </Pressable>
      ))}
    </View>
  );
});
