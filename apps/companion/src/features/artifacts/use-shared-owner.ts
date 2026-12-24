import { useMemo } from 'react';

import type { SharedRunArtifactOwner } from '@farmslot/protocol/surfaces/view-links';

/**
 * Whose files a link shared from this screen names. A pinned snapshot is named too, so the link
 * never opens the current file.
 */
export function useSharedOwner(
  runId: string,
  pinned: boolean,
  decisionId: string | undefined,
  bundleDigest: string | undefined,
): SharedRunArtifactOwner {
  return useMemo(
    () => ({
      runId,
      ...(pinned ? { decisionId, bundleDigest } : {}),
    }),
    [bundleDigest, decisionId, pinned, runId],
  );
}
