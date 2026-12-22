import { useEffect, useMemo, useState } from 'react';

import {
  type NativeSessionInfo,
  type NativeSessionWorkLinks,
  readFullWorkLinks,
  truncatedWorkLinksKey,
} from '@farmslot/protocol';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import { getResourceNativeOwnerId } from '../../lib/resource-cache';
import { createStandaloneNativeListQuery } from '../../lib/sessions-screen';
import { useConnectionStore } from '../../store/connection';

/**
 * The open session's list row, which carries the gateway-owned links its conversation snapshot
 * lacks. An ended session's row can hold only its newest links; the rest are then read.
 */
export function useLinkInventory(
  session: Pick<NativeSessionInfo, 'id' | 'executionNodeId'> | undefined,
  focused: boolean,
) {
  const observe = Boolean(session) && focused;
  const query = useMemo(
    () => (observe ? createStandaloneNativeListQuery(getResourceNativeOwnerId()) : undefined),
    [observe],
  );
  const sessions = useResourceQuery(query).data?.sessions;
  const client = useConnectionStore((state) => state.client);
  const row = sessions?.find(
    (item) => item.id === session?.id && item.executionNodeId === session.executionNodeId,
  );
  const wanted = truncatedWorkLinksKey(row);
  const [full, setFull] = useState<{ key: string; workLinks?: NativeSessionWorkLinks }>();
  const id = row?.id;
  const executionNodeId = row?.executionNodeId;
  useEffect(() => {
    if (!wanted || !client || !id || !executionNodeId) return undefined;
    let current = true;
    readFullWorkLinks(client, { id, executionNodeId }).then(
      (workLinks) => {
        if (current) setFull({ key: wanted, workLinks });
      },
      (error: unknown) => {
        // The newest links still show; the row's next change, or reopening, reads again.
        console.warn(`[linked-work] full links not read: ${String(error)}`);
      },
    );
    return () => {
      current = false;
    };
  }, [client, executionNodeId, id, wanted]);
  return useMemo(() => {
    if (!row) return undefined;
    return [full?.workLinks && full.key === wanted ? { ...row, workLinks: full.workLinks } : row];
  }, [full, row, wanted]);
}
