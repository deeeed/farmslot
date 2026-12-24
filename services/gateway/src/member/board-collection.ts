// Starts the farm's PR list and what follows from it for members.
import { fetchPRList } from '../methods/pr.js';
import { loadPRListCache, startPRListRefresher } from '../methods/pr/list-cache.js';

import { startMemberNotices } from './notices.js';

/**
 * Warm PR dashboard list: serve the last snapshot immediately, refresh in the background while a
 * client is connected, push changes as pr.list.updated. Members hear only that their own part of
 * it changed.
 */
export function startPRBoardCollection(input: {
  broadcast: (event: string, payload: unknown) => void;
  hasClients: () => boolean;
  broadcastPrincipal: (
    ownerId: string,
    event: string,
    payload: unknown,
    generation: number,
  ) => void;
}): () => void {
  loadPRListCache();
  const stopRefresher = startPRListRefresher((force) => fetchPRList({ force }), {
    broadcast: input.broadcast,
    hasClients: input.hasClients,
  });
  const stopNotices = startMemberNotices((event, owner) =>
    owner
      ? input.broadcastPrincipal(owner.ownerId, event, {}, owner.ownerGeneration)
      : input.broadcast(event, {}),
  );
  return () => {
    stopRefresher();
    stopNotices();
  };
}
