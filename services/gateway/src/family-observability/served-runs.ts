// served-runs.ts: a family's runs as its page serves them.
import { operatorRunView, type Run } from '@farmslot/protocol';

import { loadSlotVars, readSlotPools, type SlotPools } from '../core/config.js';
import { withEvalRunDisplay } from '../evals/run-display.js';
import { retainedArtifactRun } from '../run-completion/retained-artifacts.js';
import { projectArchivedRunnerUsage } from '../runtime/session-usage.js';

import { sortRunsByFreshness } from './state.js';

/**
 * Freshest first, with archived runner usage and retained artifacts, and as a person sees them:
 * the engine's own send-back hold shows no decision (ADR-065 Amendment 15).
 */
export async function servedFamilyRuns(runs: Run[]): Promise<Run[]> {
  let archivePools: Promise<SlotPools> | undefined;
  const lookupArchiveSlot = async (slotId: string) =>
    loadSlotVars(slotId, await (archivePools ??= Promise.resolve().then(readSlotPools)));
  return Promise.all(
    sortRunsByFreshness(runs).map(async (run) =>
      withEvalRunDisplay(
        operatorRunView(
          await retainedArtifactRun(await projectArchivedRunnerUsage(run, lookupArchiveSlot)),
        ),
      ),
    ),
  );
}
