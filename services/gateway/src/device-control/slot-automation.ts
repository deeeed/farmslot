import { isTerminalRunStatus, type Run, type SlotAgent } from '@farmslot/protocol';

import { activeReruns } from '../methods/recipe-active-runs.js';
import { getRun } from '../runs/store.js';

/** What a take-over on this slot would stop: an unfinished run, a recipe or a working agent. */
export function slotAutomation(
  slotId: string,
  currentRunId: string | null | undefined,
  agent: SlotAgent | string | undefined,
): { run?: Run } | null {
  const run = currentRunId ? getRun(currentRunId) : undefined;
  if (run && !isTerminalRunStatus(run.status)) return { run };
  return agent === 'working' || activeReruns.has(slotId) ? { ...(run ? { run } : {}) } : null;
}
