import { readConfigurationFromStore } from '@farmslot/protocol';
import type { ResourceReadMethod } from '@farmslot/protocol/client-cache';

import { getResourceCache, getResourceWorkspaceKey } from './resource-cache.js';

const store = { getResourceCache, getResourceWorkspaceKey };

/** One-shot configuration consumers share canonical reads; commands never use this helper. */
export function readConfiguration<T>(method: ResourceReadMethod, params: unknown = {}): Promise<T> {
  return readConfigurationFromStore<T>(store, method, params);
}
