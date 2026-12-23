import { execOnSlot, type SlotVars } from '../../core/index.js';
import { ParkedWorkError, waitForSlotGitIndex } from '../../host-services/parked-work.js';

/**
 * Why the slot may not read ready yet: the next prepare can start as soon as it does, and would
 * meet the index lock of a Git process still running here. Null once the index is free.
 */
export async function gitIndexBusy(
  vars: SlotVars,
  step: (name: string, detail: string) => void,
): Promise<string | null> {
  try {
    await waitForSlotGitIndex(vars, execOnSlot);
  } catch (error) {
    if (error instanceof ParkedWorkError && error.code === 'PARKED_WORK_GIT_BUSY')
      return `Git did not settle: ${error.message}`;
    // An unreachable or broken checkout says nothing about a lock; prepare checks it again itself.
    step('git', `Git index not checked: ${error instanceof Error ? error.message : String(error)}`);
  }
  return null;
}
