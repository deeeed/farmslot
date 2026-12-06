import { writeAuditRecord } from '../../auto-recovery/audit-writer.js';
import type { loadSlotVars } from '../../core/config.js';
import { captureRunnerTmuxPaneTail } from '../../host-services/runner-slot-ops.js';
import {
  buildPendingDegradedAgreementEntry,
  buildRunnerObservabilityAgreementEntry,
  logRunnerObservabilityAgreement,
} from '../observability-agreement.js';
import {
  buildObservabilityDegradedIntelligenceAction,
  buildObservabilityDegradedRecovery,
  logObservabilityDegradedRecovery,
} from '../observability-degraded.js';
import type { ObservabilityReading, RunnerActivity } from '../observability-types.js';

import { getRunnerDefinition, getRunnerObservability } from './definitions.js';
import { paneShowsBusyComposer } from './pane-analysis.js';
import type { RunnerSendRecoveryContext } from './types.js';

export async function recordRunnerObservabilityAgreement(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  pane: string,
  logPrefix: string,
): Promise<void> {
  const def = getRunnerDefinition(runner);
  if (def.observabilityScope !== 'event-driven') return;
  const observability = getRunnerObservability(runner);
  if (!observability) return;
  const paneBusy = paneShowsBusyComposer(pane);
  let reading: ObservabilityReading<RunnerActivity> | null = null;
  try {
    reading = await observability.getActivity(vars, target);
  } catch (error) {
    console.warn(
      `[runner-observability] activity read failed for ${vars.slotId}: ${(error as Error).message}`,
    );
  }
  logRunnerObservabilityAgreement(
    buildRunnerObservabilityAgreementEntry({
      slotId: vars.slotId,
      runner,
      target,
      logPrefix,
      paneBusy,
      reading,
      paneRetired: false,
      timestamp: Date.now(),
    }),
  );
}

export async function recordObservabilityDegradedDecision(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  degraded:
    | { signal: 'activity'; reading: ObservabilityReading<RunnerActivity> | null }
    | { signal: 'pending'; reading: ObservabilityReading<boolean> | null },
  logPrefix: string,
): Promise<void> {
  const def = getRunnerDefinition(runner);
  if (def.observabilityScope !== 'event-driven') return;
  const pane = await captureRunnerTmuxPaneTail(vars, target);
  const paneBusy = paneShowsBusyComposer(pane);
  logRunnerObservabilityAgreement(
    degraded.signal === 'pending'
      ? buildPendingDegradedAgreementEntry({
          slotId: vars.slotId,
          runner,
          target,
          logPrefix,
          paneBusy,
          promptReading: degraded.reading,
          timestamp: Date.now(),
        })
      : buildRunnerObservabilityAgreementEntry({
          slotId: vars.slotId,
          runner,
          target,
          logPrefix,
          paneBusy,
          reading: degraded.reading,
          paneRetired: true,
          timestamp: Date.now(),
        }),
  );
}

export async function emitObservabilityDegradedRecovery(
  vars: Awaited<ReturnType<typeof loadSlotVars>>,
  target: string,
  runner: string,
  logPrefix: string,
  recovery?: RunnerSendRecoveryContext,
  cause: 'hook-lapse' | 'composer-draft' = 'hook-lapse',
): Promise<void> {
  const now = Date.now();
  const composerDraft = cause === 'composer-draft';
  const action = buildObservabilityDegradedRecovery({
    slotId: vars.slotId,
    runner,
    target,
    now,
    ...(composerDraft
      ? {
          reason:
            'composer-draft-detected: live composer holds foreign/unverifiable draft text under pane-retired flag; holding send to avoid concatenation',
        }
      : {}),
  });
  logObservabilityDegradedRecovery(action, logPrefix);
  if (recovery) {
    // writeAuditRecord swallows its own IO errors and flips the run's degraded-audit flag, so a
    // failed write does not throw here and does not block the send loop's completion.
    await writeAuditRecord(
      buildObservabilityDegradedIntelligenceAction({
        runId: recovery.runId,
        now,
        runner,
        target,
        reason: action.reason,
        patternId: composerDraft ? 'composer-draft-hold' : 'observability-degraded-hold',
      }),
      { runId: recovery.runId, emit: recovery.emit ?? (() => undefined), now: new Date(now) },
    );
  }
}
