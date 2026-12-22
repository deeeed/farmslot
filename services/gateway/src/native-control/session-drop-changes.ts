// Keeps the visible drops of open sessions in step with the drop list.
import type { DropItem } from '@farmslot/protocol';

import { onDropsChanged } from '../methods/clip.js';
import { nativeObservations } from '../resources/native-observations.js';

import { sessionLinks } from './session-links.js';

/**
 * Sessions with more drops than the cap show the newest stored ones, so a drop stored again,
 * evicted or deleted can move another into view. Only readers of sessions that link it reread.
 */
function refreshLinkedSessions(changed: readonly DropItem[]): void {
  try {
    const { store, index } = sessionLinks();
    const refs = changed.flatMap(({ id, slug }) => (slug ? [id, slug] : [id]));
    // Without SQLite there is no index, and the records in memory answer instead.
    const linked = index
      ? refs
          .flatMap((id) => index.sessionsLinkedTo('session_drops', id))
          .flatMap((ref) => store.get(ref) ?? [])
      : store
          .all()
          .filter(({ workLinks, autoOverflow }) =>
            refs.some((id) => workLinks.dropIds.includes(id) || autoOverflow.dropIds.includes(id)),
          );
    const records = linked.filter((record) => record.autoOverflow.dropIds.length > 0);
    const sources = new Map(
      records.map((record) => [`${record.executionNodeId} ${record.ownerPrincipalId}`, record]),
    );
    for (const { executionNodeId, ownerPrincipalId } of sources.values())
      nativeObservations.invalidateSource(executionNodeId, ownerPrincipalId, ['native-session']);
  } catch (error) {
    // The drop change is committed; a reader that misses this is right on its next read.
    console.warn(`[session-links] could not announce changed drops: ${String(error)}`);
  }
}

onDropsChanged(refreshLinkedSessions);
