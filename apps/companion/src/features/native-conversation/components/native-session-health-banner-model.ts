import type { NativeSessionInfo } from '@farmslot/protocol';
import type { NativeContextFillMetrics } from '@farmslot/protocol/client-cache';
import { formatBytes } from '@farmslot/protocol/format';
import {
  actionableNativeSessionHealth,
  describeNativeSessionHealth,
  evaluateNativeSessionInfoHealth,
  explainNativeSessionHealth,
  formatNativeSessionHealthPillLabel,
  formatNativeSessionHealthStripDetail,
  isNativeSessionHealthSnoozed,
  type NativeSessionHealthDismissal,
  type NativeSessionHealthEvaluation,
  type NativeSessionHealthExplanation,
  type NativeSessionHealthTone,
  resolveNativeSessionHealthBannerState,
} from '@farmslot/protocol/native-session-models';

export interface CompanionSessionHealthBannerInput {
  session: NativeSessionInfo | undefined;
  contextFill: NativeContextFillMetrics | null;
  dismissal: NativeSessionHealthDismissal | undefined;
  canCompact: boolean;
  canStartHere: boolean;
  now: number;
}

export interface CompanionSessionHealthBannerModel {
  displayState: 'expanded' | 'collapsed';
  tone: Exclude<NativeSessionHealthTone, 'ok'>;
  evaluation: NativeSessionHealthEvaluation;
  explanation: NativeSessionHealthExplanation;
  pillLabel: string;
  detailLabel: string;
  accessibilityDescription: string;
  showCompact: boolean;
  /** Already snoozed for this session, so the sheet hides its snooze action. */
  snoozed: boolean;
  /** Strip action: a `warn` snoozes until critical, a `critical` collapses to the red pill. */
  snoozeLabel: 'Snooze' | 'Collapse';
  sheetSnoozeLabel: 'Snooze until critical' | 'Collapse to pill';
  confirmLabel: 'Copy brief & start new session' | 'Copy brief';
  /** Led by the journal size when the pill shows another reason first. */
  rollOverLabel: string;
}

/** Pure view-model for Companion's session-health strip, collapsed pill and details sheet. */
export function resolveCompanionSessionHealthBannerModel(
  input: CompanionSessionHealthBannerInput,
): CompanionSessionHealthBannerModel | null {
  const { session, contextFill, dismissal, canCompact, canStartHere, now } = input;
  if (!session || session.workerManaged) return null;
  const evaluation = actionableNativeSessionHealth(
    evaluateNativeSessionInfoHealth(session, contextFill?.fillPercent, now),
  );
  const displayState = resolveNativeSessionHealthBannerState(evaluation, session, dismissal);
  if (displayState === 'hidden' || evaluation.tone === 'ok') return null;
  const critical = evaluation.tone === 'critical';
  const journal = evaluation.signals.find((entry) => entry.kind === 'journal');
  const journalFirst = !journal || evaluation.signals[0] === journal;
  return {
    displayState,
    tone: evaluation.tone,
    evaluation,
    explanation: explainNativeSessionHealth(evaluation, session, contextFill, {
      now,
      handover: canStartHere ? 'copy-and-launch' : 'copy',
    }),
    pillLabel: formatNativeSessionHealthPillLabel(evaluation),
    detailLabel: formatNativeSessionHealthStripDetail(evaluation),
    accessibilityDescription: describeNativeSessionHealth(evaluation, session),
    showCompact: Boolean(canCompact && session.capabilities.contextCompaction),
    snoozed: isNativeSessionHealthSnoozed(evaluation.tone, session.id, dismissal),
    snoozeLabel: critical ? 'Collapse' : 'Snooze',
    sheetSnoozeLabel: critical ? 'Collapse to pill' : 'Snooze until critical',
    confirmLabel: canStartHere ? 'Copy brief & start new session' : 'Copy brief',
    rollOverLabel: journalFirst
      ? 'Replace session'
      : `${formatBytes(journal.value)} log · Replace session`,
  };
}
