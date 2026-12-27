import { literalReplacement } from '@farmslot/protocol/scripts/literal-replacement.mjs';

import { farmslotRoot, type SlotVars } from '../../core/index.js';
import { farmCommandRootsForSlot } from '../../fleet/farm-paths.js';

/** Point a hook's node-support placeholders and farm script paths at the slot's support bundle. */
export function commandWithHookSupport(
  command: string,
  supportDir: string,
  vars: SlotVars,
): string {
  const placeholders = command
    .replaceAll('{{node_support_dir}}', literalReplacement(supportDir))
    .replaceAll('{{NODE_SUPPORT_DIR}}', literalReplacement(supportDir));
  return [farmslotRoot(), ...farmCommandRootsForSlot(vars)].reduce(
    (cmd, root) =>
      cmd
        .replaceAll(`${root}/projects/`, literalReplacement(`${supportDir}/projects/`))
        .replaceAll(`${root}/scripts/`, literalReplacement(`${supportDir}/scripts/`)),
    placeholders,
  );
}
