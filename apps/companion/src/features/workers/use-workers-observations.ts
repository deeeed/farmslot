import { useCallback, useMemo } from 'react';

import { Methods, type TmuxWorkerListResult } from '@farmslot/protocol';
import { resourceQuery } from '@farmslot/protocol/client-cache';

import { getResourceCache, getResourceNativeOwnerId } from '../../lib/resource-cache';
import { standaloneListQueryForPrincipal } from '../../lib/sessions-screen';
import type { SessionsScope, SessionsView } from '../../lib/workbench-sessions';
import { useConnectionStore } from '../../store/connection';
import { useCopilotController } from '../copilot/use-copilot-controller';

import { useHeldRead, useLastActive } from './use-held-read';
import { useWorkbenchList } from './use-workbench-list';

const PANES_QUERY = resourceQuery<TmuxWorkerListResult>(Methods.TMUX_WORKER_LIST, {});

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
  // `workbench.list` is admin-only; a chat owner without it still reads their own chats.
  const refused = !scope.panes && list.observation.error?.code === 'AUTH_FORBIDDEN';

  const readsPanes = scope.panes || (scope.paneWatches && watchesPanes);
  const panes = useHeldRead(focused && readsPanes, PANES_QUERY);
  const readsChats = scope.pinned && (watchesChats || refused);
  const chats = useHeldRead(focused && readsChats, chatsQuery);
  const observeCopilot = focused && scope.pinned;
  const copilotVm = useLastActive(observeCopilot, useCopilotController(observeCopilot).viewModel);

  const refresh = useCallback(() => {
    if (scope.panes) void getResourceCache()?.retry(PANES_QUERY);
    else if (list.query) void getResourceCache()?.retry(list.query);
  }, [list.query, scope]);

  return {
    chats,
    copilotVm,
    list,
    panes,
    /** The read the rows on screen come from. */
    primary: scope.panes ? panes : list.observation,
    readsChats: readsChats && Boolean(chatsQuery),
    readsPanes,
    refresh,
    refused,
  };
}

export type WorkersObservations = ReturnType<typeof useWorkersObservations>;
