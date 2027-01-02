import type { Run } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import { slotFileExists } from '../core/slot-io.js';

/**
 * Determine whether native review must copy task files or missing artifacts to the slot.
 * An unreleased run whose `output.artifactBundle` was frozen in place on the same slot
 * skips redundant staging when its worker artifacts are still intact on disk.
 */
export async function needsReviewTaskCopy(
  original: Pick<Run, 'artifactBundle' | 'output' | 'slotId'>,
  vars: SlotVars,
  taskDir: string,
  markerExists: boolean,
): Promise<boolean> {
  if (!markerExists || original.artifactBundle) return true;
  if (!original.output?.artifactBundle) return false;
  if (original.slotId !== vars.slotId) return true;
  const intact = await slotFileExists(
    vars,
    `${vars.remoteRepo}/${taskDir}/artifacts/harness-provenance.json`,
  );
  return !intact;
}
