import { html, nothing } from 'lit';

import type { NativeSessionInfo } from '@farmslot/protocol';

import '../native-session-quota-banner.js';

import { showChangedSession } from './native-session-view-action-effects.js';
import type { NativeSessionViewState } from './native-session-view-state.js';

/** The rate-limited chat banner over the timeline; it hides itself while no limit applies. */
export function renderQuotaBanner(
  host: NativeSessionViewState,
  session: NativeSessionInfo | undefined,
) {
  const { quotaStop, watches } = host.sessionWatches;
  if (!session || host.worker || session.workerManaged) return nothing;
  if (!quotaStop && !watches.some(({ spec }) => spec.kind === 'quota')) return nothing;
  return html`<native-session-quota-banner
    .api=${host.api}
    .session=${session}
    .stop=${quotaStop}
    .watches=${watches}
    .actions=${{
      resumeAtReset: (failedCommandId: string) =>
        host.sessionWatches.resumeAtReset(failedCommandId),
      cancel: (watchId: string) => host.sessionWatches.cancel(watchId),
      switched: (changed: NativeSessionInfo) => showChangedSession(host, changed),
    }}
    ?disabled=${host.busy || !host.connected}
  ></native-session-quota-banner>`;
}
