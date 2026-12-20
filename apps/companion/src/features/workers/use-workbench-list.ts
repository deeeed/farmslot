import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Methods, type WorkbenchListResult } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import { getResourceCache } from '../../lib/resource-cache';
import {
  appendWorkbenchPage,
  joinWorkbenchPages,
  type SessionsView,
  workbenchListRequest,
  type WorkbenchMorePages,
  type WorkbenchPage,
} from '../../lib/workbench-sessions';

import { useHeldRead, useLastActive } from './use-held-read';

/** The `workbench.list` rows of a view: its first page, live, and the pages asked for after it. */
export function useWorkbenchList({
  active,
  showClosed,
  view,
}: {
  active: boolean;
  showClosed: boolean;
  view: SessionsView;
}) {
  const request = useMemo(() => workbenchListRequest(view, showClosed), [showClosed, view]);
  const params = 'params' in request ? request.params : undefined;
  const query = useMemo(
    () => params && resourceQuery<WorkbenchListResult>(Methods.WORKBENCH_LIST, params),
    [params],
  );
  const observation = useHeldRead(active, query);
  // A held answer keeps the request it was read for, whatever the hidden list's view becomes.
  const shown = useShownPage(
    `${view.facet} ${view.kind}`,
    useLastActive(active, query?.id ?? ''),
    observation.data,
    Boolean(observation.error),
  );
  const page = shown?.page;
  // While another request's page is on screen its cursor must not be read with these filters.
  const continuable = Boolean(query) && shown?.request === query?.id;

  const [more, setMore] = useState<WorkbenchMorePages>();
  const [wanted, setWanted] = useState<{ request: string; revision: string; cursor: string }>();
  const loaded = useMemo(
    () => shown && joinWorkbenchPages(shown.request, shown.page, more),
    [more, shown],
  );
  // A page is wanted only for the rows it continues: new rows drop the request with its cursor.
  const cursor =
    continuable && wanted?.request === loaded?.request && wanted?.revision === loaded?.revision
      ? wanted?.cursor
      : undefined;
  const moreQuery = useMemo(
    () =>
      params && cursor
        ? resourceQuery<WorkbenchListResult>(Methods.WORKBENCH_LIST, { ...params, cursor })
        : undefined,
    [cursor, params],
  );
  const next = useResourceQuery(active ? moreQuery : undefined);

  useEffect(() => {
    if (!query || !moreQuery || !loaded || !next.data) return;
    setWanted(undefined);
    if (next.data.stale) {
      // The rows moved under the cursor: start again from the first page.
      setMore(undefined);
      void getResourceCache()?.retry(query);
    } else {
      setMore(appendWorkbenchPage(loaded, next.data));
    }
  }, [loaded, moreQuery, next.data, query]);

  const loadMore = useCallback(() => {
    if (moreQuery) void getResourceCache()?.retry(moreQuery);
    else if (continuable && loaded?.nextCursor) {
      const { nextCursor, request: id, revision } = loaded;
      setWanted({ request: id, revision, cursor: nextCursor });
    }
  }, [continuable, loaded, moreQuery]);
  const moreError = moreQuery ? next.error?.message : undefined;

  return {
    counts: page?.counts,
    loadMore,
    loading: Boolean(params) && !observation.data && !observation.error,
    moreError,
    loadingMore: Boolean(moreQuery) && !moreError,
    observation,
    query,
    /** Why the gateway's grammar refuses the search text. */
    refusal: 'error' in request ? request.error : '',
    remaining: continuable && loaded?.nextCursor && page ? page.total - loaded.rows.length : 0,
    rows: loaded?.rows,
  };
}

/** A first page and the request it answers. */
interface ShownPage {
  scope: string;
  request: string;
  page: WorkbenchPage;
}

/**
 * The page on screen: the view's own answer, or while new search text is read or refused, the
 * last one of the same facet and kind, so typing does not blank the list.
 */
function useShownPage(
  scope: string,
  request: string,
  answer: WorkbenchListResult | undefined,
  failed: boolean,
): ShownPage | undefined {
  const shown = useRef<ShownPage | undefined>(undefined);
  if (answer && !answer.stale) {
    // Kept identical while nothing changed, so the rows built from it are not rebuilt.
    if (shown.current?.page !== answer || shown.current.request !== request)
      shown.current = { scope, request, page: answer };
  } else if (failed || shown.current?.scope !== scope) shown.current = undefined;
  return shown.current;
}
