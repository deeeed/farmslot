import {
  type GatewayResourceCache,
  resourceQuery,
  type ResourceReadMethod,
} from './client-cache/index.js';

export interface ConfigurationResourceStore {
  getResourceCache(): GatewayResourceCache | undefined;
  getResourceWorkspaceKey(): string | undefined;
}

/**
 * One-shot configuration consumers share canonical reads from a resource cache store;
 * commands never use this helper.
 */
export async function readConfigurationFromStore<T>(
  store: ConfigurationResourceStore,
  method: ResourceReadMethod,
  params: unknown = {},
): Promise<T> {
  const cache = store.getResourceCache();
  const owner = store.getResourceWorkspaceKey();
  if (!cache) throw new Error('Configuration store is unavailable');
  const query = resourceQuery<T>(method, params);
  if (!query.dependencies.some((key) => key.family === 'configuration')) {
    throw new Error('Expected a registered configuration read');
  }
  let state = cache.read(query);
  if (state.status !== 'ready') state = await cache.retry(query);
  if (cache !== store.getResourceCache() || owner !== store.getResourceWorkspaceKey()) {
    throw new Error('Configuration owner changed during read');
  }
  if (state.status !== 'ready' || state.data === undefined) {
    throw new Error(state.error?.message ?? 'Wait for current configuration before acting');
  }
  return state.data;
}
