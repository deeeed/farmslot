// How a blind trial restore command ended, and the repo verdict a finished restore refreshes.
import { NodeLinkFailure } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';

/** The node admitted the restore command but never confirmed how it ended: Git may still move. */
export class BlindRestoreOutcomeUnknownError extends Error {
  constructor(cause: Error) {
    super(`Blind trial Git restore outcome is unknown: ${cause.message}`, { cause });
    this.name = 'BlindRestoreOutcomeUnknownError';
  }
}

/**
 * Rethrow a restore command's failure, as an unknown outcome when the node admitted it: every
 * transport or NodeLink failure past admission leaves the command's closeout unknown.
 */
export async function rethrowRestoreFailure(error: unknown): Promise<never> {
  // Lazy: the transport graph loads only when a restore command actually failed.
  const { NodeTransportUnavailableError } = await import('../fleet/node-rpc.js');
  if (error instanceof NodeLinkFailure && error.details?.admitted !== false)
    throw new BlindRestoreOutcomeUnknownError(error);
  if (error instanceof NodeTransportUnavailableError && error.admitted !== false)
    throw new BlindRestoreOutcomeUnknownError(error);
  throw error;
}

/** Selection reads the saved repo verdict, which may still name this trial's isolated Git. */
export async function refreshRepoVerdict(vars: SlotVars): Promise<void> {
  const { reprobeSlotRepoBlocker } = await import('../methods/slot/slot-tracking.js');
  const probe = await reprobeSlotRepoBlocker(vars).catch((error: unknown) => ({
    readable: false as const,
    error: (error as Error).message,
  }));
  if (!probe.readable)
    console.warn(
      `[blind-trial] ${vars.slotId}: repo verdict not refreshed after restore: ${probe.error}`,
    );
}
