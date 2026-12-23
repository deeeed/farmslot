import { isSupersededRead, type ResourceQuery } from '@farmslot/protocol/client-cache';

import { currentFarmConnection } from '../../lib/connection-authority';
import { getResourceCache, getResourceWorkspaceKey } from '../../lib/resource-cache';
import { useConnectionStore } from '../../store/connection';

/** The farm an action starts on, so a second request never reaches another one. */
export function homeConnection() {
  const { client, status } = useConnectionStore.getState();
  if (!client || status !== 'connected') throw new Error('Connect to the gateway first.');
  const connected = currentFarmConnection(client, useConnectionStore.getState);
  const farm = getResourceWorkspaceKey() ?? '';
  const current = () => connected() && farm === (getResourceWorkspaceKey() ?? '');
  return {
    client,
    farm,
    requireCurrent() {
      if (!current()) throw new Error('The gateway connection changed. Try again.');
    },
  };
}

export type HomeConnection = ReturnType<typeof homeConnection>;

/** The gateway refuses a read whose source changed while it ran; it is then tried again. */
const READ_TRIES = 3;

/** One read that starts now and must succeed. It asks no other farm than the one it began on. */
export async function readNow<T>(
  { requireCurrent }: Pick<HomeConnection, 'requireCurrent'>,
  query: ResourceQuery<T>,
): Promise<T> {
  requireCurrent();
  const cache = getResourceCache();
  if (!cache) throw new Error('Connect to the gateway first.');
  const startedAt = Date.now();
  let state = await cache.retry(query);
  for (let tries = 1; tries < READ_TRIES && isSupersededRead(state.error); tries += 1) {
    requireCurrent();
    state = await cache.retry(query);
  }
  requireCurrent();
  if (state.error) throw new Error(state.error.message);
  if (state.data === undefined || (state.observedAt ?? -Infinity) < startedAt)
    throw new Error('The gateway did not answer. Try again');
  return state.data;
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
