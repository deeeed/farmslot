import {
  type DeriveNativeSessionActivityInput,
  Methods,
  type NativeSessionInfo,
  summarizeNativeSessionLiveness,
} from '@farmslot/protocol';
import { canSteerAllQueuedFollowUps } from '@farmslot/protocol/native-session-models/queued-followups';

import type { NativeActivityPanel } from '../native-session-liveness-ui.js';

import { runSessionAction } from './native-session-view-action-effects.js';
import { cancelQueuedFollowUp } from './native-session-view-composer-effects.js';
import { computeCanStop } from './native-session-view-model.js';
import { steerAllQueuedFollowUps } from './native-session-view-queued-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

export function resolveCachedLivenessSummary(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
) {
  if (!session || !host.connected || !host.caughtUp) return null;
  const events = host.transcript.events;
  const lastEventAt = host.historyObservation.data?.lastEventAt;
  const cached = host.livenessSummaryCache;
  if (cached && cached.events === events && cached.lastEventAt === lastEventAt) {
    return cached.summary;
  }
  const summary = summarizeNativeSessionLiveness({ events, lastEventAt });
  host.livenessSummaryCache = { events, lastEventAt, summary };
  return summary;
}

interface ActivityMemo {
  deps: readonly unknown[];
  panel: NativeActivityPanel;
}

const activityMemo = new WeakMap<NativeSessionViewState, ActivityMemo>();

function sameDeps(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function activityInput(
  host: NativeSessionViewState,
  session: NativeSessionInfo,
): DeriveNativeSessionActivityInput {
  return {
    session,
    events: host.transcript.events,
    receipts: host.receipts,
    pendingRequests: host.requests,
    watches: host.sessionWatches.watches,
    localCommand: [...host.queuedCommands, ...(host.localCommand ? [host.localCommand] : [])],
  };
}

/**
 * The Activity pill and drawer inputs plus their 1-click controls, wired to the view's existing
 * actions. The same object returns while nothing it reads changed, so the pill skips re-deriving.
 */
export function resolveActivityPanel(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
): NativeActivityPanel | undefined {
  if (!session || !host.connected || !host.caughtUp) return undefined;
  const canInterrupt = computeCanStop(host, session);
  const controlsDisabled = !host.connected || !host.inputAllowed || host.busy;
  const deps = [
    session,
    host.transcript.events,
    host.receipts,
    host.requests,
    host.sessionWatches.watches,
    host.sessionWatches.error,
    host.localCommand,
    host.queuedCommands,
    canInterrupt,
    controlsDisabled,
  ];
  const cached = activityMemo.get(host);
  if (cached && sameDeps(cached.deps, deps)) return cached.panel;
  const panel: NativeActivityPanel = {
    sessionKey: `${session.executionNodeId}:${session.id}`,
    input: activityInput(host, session),
    canInterrupt,
    controlsDisabled,
    watchError: host.sessionWatches.error,
    interrupt: () => void runSessionAction(host, Methods.NATIVE_SESSION_INTERRUPT),
    // A queued follow-up runs next once the running turn stops, matching the queue strip's Steer.
    steer: () => void runSessionAction(host, Methods.NATIVE_SESSION_INTERRUPT),
    steerAll: (items) => {
      if (canSteerAllQueuedFollowUps(session, items, host.requests))
        void steerAllQueuedFollowUps(host, items);
    },
    cancelQueued: (item) => void cancelQueuedFollowUp(host, item),
    cancelWatch: (watchId) => void host.sessionWatches.cancel(watchId),
  };
  activityMemo.set(host, { deps, panel });
  return panel;
}
