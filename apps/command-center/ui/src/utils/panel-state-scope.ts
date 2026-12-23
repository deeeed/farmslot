import { getResourceNativeOwnerId, getResourceWorkspaceKey } from '../resource-cache.js';

import { resolveDispatchPreferenceScope } from './ui-preferences-storage.js';

/** Whose panel choices these are; undefined until the gateway or its saved record names an owner. */
export function panelStateScope(): string | undefined {
  return resolveDispatchPreferenceScope(getResourceNativeOwnerId(), getResourceWorkspaceKey());
}
