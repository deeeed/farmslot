import React from 'react';
import { Text, View } from 'react-native';

import { type Run } from '@farmslot/protocol';

import { type DecisionPresentation } from '../../../lib/decision-presentation';
import { baseStyles, colors } from '../../../lib/theme';
import { AskReviewer } from '../../workspace-shared/ReviewPublication';
import { type DecisionDetail } from '../decision-workspace-model';
import { decisionWorkspaceStyles as styles } from '../styles/decision-workspace.styles';

import { Meta } from './DecisionCockpitPrimitives';

export const DECISION_TONE_COLORS = {
  ok: colors.statusOk,
  warn: colors.statusWarn,
  fail: colors.statusFail,
  info: colors.accent,
} as const;

export const DecisionHeaderCard = React.memo(function DecisionHeaderCard({
  decision,
  presentation,
  sourceRun,
  embedded,
}: {
  decision: DecisionDetail;
  presentation: DecisionPresentation;
  sourceRun: Run | null;
  embedded: boolean;
}) {
  const toneColor = DECISION_TONE_COLORS[presentation.tone];

  return (
    <View style={[styles.headerCard, { borderLeftColor: toneColor }]}>
      <View style={styles.row}>
        <View style={[styles.kindBadge, { backgroundColor: toneColor + '25' }]}>
          <Text style={[styles.kindText, { color: toneColor }]}>{presentation.kindLabel}</Text>
        </View>
        <Text style={styles.ageText}>{new Date(decision.createdAt).toLocaleTimeString()}</Text>
      </View>
      <Text style={styles.title}>{presentation.title}</Text>
      {decision.type === 'engine_review_posting' ? <AskReviewer run={sourceRun} /> : null}
      <Text style={baseStyles.textSecondary}>
        {presentation.summary || presentation.description}
      </Text>
      {!embedded ? (
        <View style={styles.metaGrid}>
          <Meta label="Run" value={presentation.ticketOrPr ?? presentation.runId ?? '-'} />
          <Meta label="Slot" value={presentation.slotId ?? '-'} />
          <Meta label="Branch" value={presentation.branch ?? '-'} />
          <Meta label="Model" value={presentation.model ?? presentation.runner ?? '-'} />
        </View>
      ) : null}
    </View>
  );
});
