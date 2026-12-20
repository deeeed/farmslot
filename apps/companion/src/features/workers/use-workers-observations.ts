import { useCallback, useEffect, useMemo, useRef } from 'react';

import { Methods, type TmuxWorkerListResult } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { getResourceCache, getResourceNativeOwnerId } from '../../lib/resource-cache';
import { openNativeRunHistory, retryNativeRuns } from '../../lib/run-collections';
import { standaloneListQueryForPrincipal } from '../../lib/sessions-screen';
import { ownRowSearch, searchesClosedRuns } from '../../lib/workbench-own-rows';
import type { SessionsScope, SessionsView } from '../../lib/workbench-sessions';
import { useConnectionStore } from '../../store/connection';
import { useRunStore } from '../../store/runs';
import { useCopilotController } from '../copilot/use-copilot-controller';

import { useHeldRead, useLastActive } from './use-held-read';
import { useWorkbenchList } from './use-workbench-list';

const PANES_QUERY = resourceQuery<TmuxWorkerListResult>(Methods.TMUX_WORKER_LIST, {});

/**
 * Whether the gateway serves this principal the admin-only workbench: `asking` while the list is
 * being read, and `unasked` when this view reads none or the read failed for another reason.
 */
export type WorkbenchAccess = 'asking' | 'unasked' | 'served' | 'refused';

function useWorkbenchAccess(
  list: ReturnType<typeof useWorkbenchList>,
  refused: boolean,
  listed: boolean,
): WorkbenchAccess {
  // One answer settles it for the visit, so a filter being read does not blank open details.
  const served = useRef(false);
  if (list.observation.data) served.current = true;
  if (refused) return 'refused';
  if (served.current) return 'served';
  return listed && list.query && !list.observation.error ? 'asking' : 'unasked';
}

/** The reads of the Sessions tab, each observed only while the view shows what it carries. */
export function useWorkersObservations({
  focused,
  scope,
  showClosed,
  view,
  watchesChats,
  watchesPanes,
}: {
  focused: boolean;
  scope: SessionsScope;
  showClosed: boolean;
  view: SessionsView;
  watchesChats: boolean;
  watchesPanes: boolean;
}) {
  const principalId = useConnectionStore((s) => s.principalId);
  const chatsQuery = useMemo(
    () => standaloneListQueryForPrincipal(principalId, getResourceNativeOwnerId),
    [principalId],
  );
  const list = useWorkbenchList({ active: focused && !scope.panes, showClosed, view });
  // `workbench.list` is admin-only. A principal without it still has their own chats, and the runs
  // an operator may list; Needs you, Holding device and tmux searches have no other read.
  const refused = !scope.panes && list.observation.error?.code === 'AUTH_FORBIDDEN';
  const access = useWorkbenchAccess(list, refused, !scope.panes);
  const farm = useConnectionStore((s) => s.workspaceAccess === 'farm');
  const listsRuns = refused && scope.runs && farm;
  const observesRuns = focused && listsRuns;
  const runs = useLastActive(
    focused,
    useRunStore((s) => (observesRuns ? s.observation : undefined)),
  );
  const ownSearch = useMemo(() => ownRowSearch(view.query, showClosed), [showClosed, view.query]);
  const readsHistory = observesRuns && searchesClosedRuns(ownSearch);
  useEffect(() => {
    if (readsHistory) void openNativeRunHistory();
  }, [readsHistory]);

  // Panes are admin-only too, so pinned ones are not read above a refused list.
  const readsPanes = scope.panes || (scope.paneWatches && watchesPanes && !refused);
  const panes = useHeldRead(focused && readsPanes, PANES_QUERY);
  const readsChats = scope.pinned && (watchesChats || refused);
  const chats = useHeldRead(focused && readsChats, chatsQuery);
  // An operator need not own chats: that refusal says nothing about the runs they may list.
  const onlyRuns = listsRuns && chats.error?.code === 'AUTH_FORBIDDEN';
  /** What stands in for the refused rows, if anything does. */
  const instead = refused && scope.pinned && !onlyRuns ? chats : runs;
  const observeCopilot = focused && scope.pinned;
  const copilotVm = useLastActive(observeCopilot, useCopilotController(observeCopilot).viewModel);

  const refresh = useCallback(() => {
    if (listsRuns) void retryNativeRuns();
    if (refused && scope.pinned && chatsQuery) void getResourceCache()?.retry(chatsQuery);
    if (scope.panes) void getResourceCache()?.retry(PANES_QUERY);
    else if (list.query) void getResourceCache()?.retry(list.query);
  }, [chatsQuery, list.query, listsRuns, refused, scope]);

  return {
    access,
    chats,
    copilotVm,
    list,
    panes,
    /** The read the rows on screen come from. */
    primary: scope.panes ? panes : (instead ?? list.observation),
    readsChats: readsChats && Boolean(chatsQuery) && !onlyRuns,
    readsPanes,
    refresh,
    /** The rows come from the caller's own reads because the workbench is refused. */
    ownRows: Boolean(instead),
    ownSearch,
    runs,
  };
}

export type WorkersObservations = ReturnType<typeof useWorkersObservations>;
