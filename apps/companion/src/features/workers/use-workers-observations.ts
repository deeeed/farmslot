import { useCallback, useMemo, useRef } from 'react';

import {
  Methods,
  type NativeSessionListResult,
  type TmuxWorkerListResult,
} from '@farmslot/protocol';
import { nativeObservationQuery, resourceQuery } from '@farmslot/protocol/client-cache';

import { useResourceQuery } from '../../hooks/useResourceQuery';
import { getResourceCache, getResourceNativeOwnerId } from '../../lib/resource-cache';
import {
  type SessionTransportFilter,
  shouldObserveNativeSessions,
} from '../../lib/sessions-screen';
import { useConnectionStore } from '../../store/connection';
import { useCopilotController } from '../copilot/use-copilot-controller';

export function useWorkersObservations({
  focused,
  transportFilter,
}: {
  focused: boolean;
  transportFilter: SessionTransportFilter;
}) {
  const principalId = useConnectionStore((s) => s.principalId);
  const query = useMemo(
    () => resourceQuery<TmuxWorkerListResult>(Methods.TMUX_WORKER_LIST, {}),
    [],
  );
  const observeNative = shouldObserveNativeSessions(focused, transportFilter);
  const nativeOwner = useMemo(() => {
    void principalId;
    return getResourceNativeOwnerId();
  }, [principalId]);
  const nativeQuery = useMemo(
    () =>
      nativeOwner
        ? nativeObservationQuery<NativeSessionListResult>(
            Methods.NATIVE_SESSION_LIST,
            {},
            nativeOwner,
          )
        : undefined,
    [nativeOwner],
  );
  const live = useResourceQuery(focused ? query : undefined);
  const liveNative = useResourceQuery(observeNative ? nativeQuery : undefined);
  const liveCopilot = useCopilotController(observeNative);

  // Blur drops the subscription, not the rows: the hidden tab keeps its last list, so coming back
  // does not rebuild every row while the reread is in flight. The ref only ever holds a snapshot
  // this render already read, so writing it here is safe.
  const lastFocused = useRef(live);
  if (focused) lastFocused.current = live;
  const observation = focused ? live : lastFocused.current;

  const lastFocusedNative = useRef(liveNative);
  if (observeNative) lastFocusedNative.current = liveNative;
  const nativeObservation = observeNative ? liveNative : lastFocusedNative.current;

  const lastFocusedCopilot = useRef(liveCopilot.viewModel);
  if (observeNative) lastFocusedCopilot.current = liveCopilot.viewModel;
  const copilotVm = observeNative ? liveCopilot.viewModel : lastFocusedCopilot.current;

  const refresh = useCallback(() => getResourceCache()?.retry(query), [query]);

  return {
    copilotVm,
    nativeObservation,
    nativeQuery,
    observation,
    refresh,
    refreshing: observation.status === 'loading',
  };
}
