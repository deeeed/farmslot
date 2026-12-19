// Whose entities a caller sees in full on the workbench.
import type { Principal } from '@farmslot/protocol';

import { isStandaloneAdmin, standaloneOwners } from '../security/native-standalone.js';

import type { WorkbenchPrincipalScope } from './types.js';

export function resolveWorkbenchPrincipalScope(
  principal: Principal | undefined,
): WorkbenchPrincipalScope {
  if (!principal) {
    return { callerAuthorized: true };
  }
  const owned = new Set<string>([principal.id]);
  if (isStandaloneAdmin(principal)) {
    for (const ownerId of standaloneOwners(principal).values()) {
      owned.add(ownerId);
    }
  }
  return {
    callerPrincipalId: principal.id,
    ownedPrincipalIds: owned,
    callerAuthorized: true,
  };
}
