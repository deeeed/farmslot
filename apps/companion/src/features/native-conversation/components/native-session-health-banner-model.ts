import type { NativeSessionInfo } from '@farmslot/protocol';
import type { NativeContextFillMetrics } from '@farmslot/protocol/client-cache';
import {
  describeNativeSessionHealth,
  evaluateNativeSessionInfoHealth,
  formatNativeSessionHealthPillLabel,
  formatNativeSessionHealthStripDetail,
  type NativeSessionHealthDismissal,
  type NativeSessionHealthEvaluation,
  type NativeSessionHealthTone,
  nativeSessionHealthTurnKey,
  resolveNativeSessionHealthBannerState,
} from '@farmslot/protocol/native-session-models';

export interface CompanionSessionHealthBannerInput {
  session: NativeSessionInfo | undefined;
  contextFill: NativeContextFillMetrics | null;
  dismissal: NativeSessionHealthDismissal | undefined;
  canCompact: boolean;
  canStartHere: boolean;
  copyFailed: boolean;
  now: number;
}

export interface CompanionSessionHealthBannerModel {
  displayState: 'expanded' | 'collapsed';
  tone: Exclude<NativeSessionHealthTone, 'ok'>;
  turnKey: string;
  evaluation: NativeSessionHealthEvaluation;
  pillLabel: string;
  detailLabel: string;
  accessibilityDescription: string;
  showCompact: boolean;
  handoverLabel: string;
}

/** Pure view-model for Companion's compact dismissible session-health strip and collapsed pill. */
export function resolveCompanionSessionHealthBannerModel(
  input: CompanionSessionHealthBannerInput,
): CompanionSessionHealthBannerModel | null {
  const { session, contextFill, dismissal, canCompact, canStartHere, copyFailed, now } = input;
  if (!session || session.workerManaged) return null;
  const evaluation = evaluateNativeSessionInfoHealth(session, contextFill?.fillPercent, now);
  const turnKey = nativeSessionHealthTurnKey(session);
  const displayState = resolveNativeSessionHealthBannerState(evaluation.tone, dismissal, turnKey);
  if (displayState === 'hidden' || evaluation.tone === 'ok') return null;
  return {
    displayState,
    tone: evaluation.tone,
    turnKey,
    evaluation,
    pillLabel: formatNativeSessionHealthPillLabel(evaluation),
    detailLabel: formatNativeSessionHealthStripDetail(evaluation),
    accessibilityDescription: describeNativeSessionHealth(evaluation),
    showCompact: Boolean(canCompact && session.capabilities.contextCompaction),
    handoverLabel: copyFailed ? 'Retry' : canStartHere ? 'Hand over' : 'Copy brief',
  };
}
