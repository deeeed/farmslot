// The project's recycle hook, run by a release once the checkout is back to idle.
import {
  execOnSlot,
  expandHook,
  expandRecycleCmd,
  type ProjectVars,
  type RawProjectJson,
  type SlotVars,
} from '../../core/index.js';

import {
  stopReleasedSlotResources,
  type StopReleasedSlotResourcesOptions,
} from './release-stop-resources.js';

/** Recycle the app. Returns what a full reset could not stop again after it. */
export async function recycleApp(input: {
  vars: SlotVars;
  projectJson: RawProjectJson;
  projectVars: ProjectVars | undefined;
  owner: string | null;
  stops: StopReleasedSlotResourcesOptions;
}): Promise<string | null> {
  const { vars, projectJson, projectVars, owner, stops } = input;
  const { step, assertClaim, all } = stops;
  step('recycle', 'Recycling app...');
  const recycleCmd = vars.recycleCmd
    ? expandRecycleCmd(vars)
    : expandHook('recycle', projectJson, vars, projectVars);
  if (!recycleCmd) {
    step('recycle', 'No recycle command configured');
    return null;
  }
  await assertClaim();
  await execOnSlot(vars, recycleCmd);
  step('recycle', 'App recycled');
  // The hook may start the runtime again.
  return all ? stopReleasedSlotResources(vars.slotId, owner, stops) : null;
}
