// Records for standalone sessions their own execution node lists with a detected git repo.
import { isNativeSessionId, normalizeNativeSessionCwdGit } from '@farmslot/protocol';

import {
  ensureSessionLinksRecord,
  saveSessionLinks,
  sessionLinks,
  type SessionRow,
} from './session-links.js';

/**
 * Gives a standalone session listed by its own execution node, with a detected repo, the record
 * `repo:` and `branch:` search needs. Only rows naming the routed node and owner count: a node
 * cannot create records for another node or owner. A launch still in flight merges its links in.
 */
export function recordListedSessions(
  owner: string,
  executionNodeId: string,
  sessions: readonly SessionRow[],
): void {
  for (const session of sessions) {
    const detected = normalizeNativeSessionCwdGit(session.cwdGit);
    if (
      !detected ||
      session.workerManaged ||
      session.ownerPrincipalId !== owner ||
      (session.executionNodeId ?? 'local') !== executionNodeId ||
      !isNativeSessionId(session.id) ||
      sessionLinks().store.get({ executionNodeId, sessionId: session.id })
    )
      continue;
    const created = ensureSessionLinksRecord({
      ...session,
      executionNodeId,
      ownerPrincipalId: owner,
    });
    saveSessionLinks({ ...created, detectedOnly: true, detectedGit: detected });
  }
}
