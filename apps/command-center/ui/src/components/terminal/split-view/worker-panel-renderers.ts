import { html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import { sourceObservationAge } from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { heldDataIsSaved } from '../../shared/resource-query-controller.js';
import {
  encodeWorkerTerminalRef,
  isCopilotSessionActive,
  nativeSessionSearchText,
  partitionStandaloneNativeSessions,
  sessionsEmptyMessage,
  type SessionTransportFilter,
  type WorkerPaneFilter,
} from '../split-view-model.js';

import { setTransportFilter, setWorkerPaneFilter } from './pane-actions-controller.js';
import {
  filteredWorkers,
  matchesWorkerSearch,
  watchEntries,
  workerFilterCounts,
} from './selectors.js';
import type { TerminalSplitViewHost } from './types.js';
import {
  renderLiveWorker,
  renderNativeSessionCard,
  renderPinnedCopilotCard,
  renderWatchEntry,
} from './worker-card-renderers.js';

function renderWorkerReadStatus(host: TerminalSplitViewHost) {
  const state = host._workerObservation;
  const sourceError = state.data?.nodes
    .filter((node) => !node.ok)
    .map((node) => `${node.nodeId}: ${node.error ?? 'worker inventory unavailable'}`)
    .join('; ');
  const error = state.error?.message ?? sourceError;
  return html`
    ${state.data &&
    state.status !== 'ready' &&
    (state.status !== 'stale' || !host._workerInventoryVerified || heldDataIsSaved(state))
      ? html`<div data-worker-inventory-freshness="stale">
          Saved workers, ${sourceObservationAge(state.observedAt)}. Session actions wait for a
          current read.
        </div>`
      : nothing}
    ${state.status === 'unsupported'
      ? html`<div>Worker updates are unavailable on this gateway.</div>`
      : nothing}
    ${error
      ? html`<div class="worker-error" role="alert" data-worker-inventory-error>
          ${error}
          <button
            class="layout-btn"
            ?disabled=${gateway.connectionState !== 'connected'}
            @click=${() => host.workerQuery.retry()}
          >
            Retry reading workers
          </button>
        </div>`
      : nothing}
  `;
}

function transportButtonLabel(
  transport: SessionTransportFilter,
  showNative: boolean,
  nativeCount: number,
  tmuxCount: number,
): string {
  if (transport === 'all') return showNative ? `All ${nativeCount + tmuxCount}` : 'All';
  if (transport === 'native') return showNative ? `Native ${nativeCount}` : 'Native';
  return `Tmux ${tmuxCount}`;
}

function workerFilterLabel(
  filter: WorkerPaneFilter,
  counts: Record<WorkerPaneFilter, number>,
): string {
  if (filter === 'adhoc') return `Unmanaged ${counts.adhoc}`;
  if (filter === 'farmslot') return `Farmslot ${counts.farmslot}`;
  return `All tmux ${counts.all}`;
}

function renderWorkerFilterRow(
  host: TerminalSplitViewHost,
  opts: {
    showNative: boolean;
    showTmux: boolean;
    nativeCount: number;
    tmuxCount: number;
    closedNativeCount: number;
    counts: Record<WorkerPaneFilter, number>;
  },
) {
  return html`
    <div class="worker-filter-row">
      <input
        class="worker-search"
        type="search"
        aria-label="Search sessions"
        placeholder="Search native & tmux sessions, machines, folders…"
        .value=${host._workerSearch}
        @input=${(event: Event) => {
          host._workerSearch = (event.target as HTMLInputElement).value;
        }}
      />
      ${(['all', 'native', 'tmux'] as SessionTransportFilter[]).map(
        (transport) => html`
          <button
            class="worker-filter-btn ${host._transportFilter === transport ? 'active' : ''}"
            data-testid=${`sessions-transport-${transport}`}
            @click=${() => setTransportFilter(host, transport)}
          >
            ${transportButtonLabel(transport, opts.showNative, opts.nativeCount, opts.tmuxCount)}
          </button>
        `,
      )}
      ${opts.showNative && opts.closedNativeCount > 0
        ? html`
            <button
              class="worker-filter-btn ${host._showClosedNative ? 'active' : ''}"
              data-testid="sessions-toggle-closed"
              @click=${() => {
                host._showClosedNative = !host._showClosedNative;
              }}
            >
              ${host._showClosedNative
                ? `Hide closed (${opts.closedNativeCount})`
                : `Show closed (${opts.closedNativeCount})`}
            </button>
          `
        : nothing}
      ${opts.showTmux
        ? (['adhoc', 'farmslot', 'all'] as WorkerPaneFilter[]).map(
            (filter) => html`
              <button
                class="worker-filter-btn ${host._workerPaneFilter === filter ? 'active' : ''}"
                @click=${() => setWorkerPaneFilter(host, filter)}
              >
                ${workerFilterLabel(filter, opts.counts)}
              </button>
            `,
          )
        : nothing}
    </div>
  `;
}

function copilotMatchesWorkerSearch(host: TerminalSplitViewHost, copilotActive: boolean): boolean {
  if (!copilotActive || !host._copilotSession) return false;
  return matchesWorkerSearch(
    host._workerSearch,
    [
      'co-pilot',
      'copilot',
      'native',
      host._copilotSession.runner,
      host._copilotSession.model,
      host._copilotSession.status,
    ]
      .filter(Boolean)
      .join(' '),
  );
}

export function renderWorkerPanel(host: TerminalSplitViewHost) {
  const entries = watchEntries(host);
  const liveWorkers = filteredWorkers(host);
  const counts = workerFilterCounts(host);
  const watched = new Set(host._workerWatchItems.map((item) => encodeWorkerTerminalRef(item.ref)));
  const liveUnwatched = liveWorkers.filter(
    (worker) => !watched.has(encodeWorkerTerminalRef(worker.ref)),
  );
  const copilotActive = isCopilotSessionActive(host._copilotSession);
  const { active: activeNative, closed: closedNative } = partitionStandaloneNativeSessions(
    host._nativeSessions,
    host._globalFilters,
    host._copilotSession,
    host._localGatewayMachine,
  );
  const standaloneNative = host._showClosedNative
    ? [...activeNative, ...closedNative]
    : activeNative;
  const matchingNative = standaloneNative.filter((session) =>
    matchesWorkerSearch(host._workerSearch, nativeSessionSearchText(session)),
  );
  const copilotMatches = copilotMatchesWorkerSearch(host, copilotActive);
  const showNative = host._transportFilter !== 'tmux';
  const showTmux = host._transportFilter !== 'native';
  const nativeCount = standaloneNative.length + (copilotActive ? 1 : 0);
  const tmuxCount = counts.all;
  const visibleNativeCount = showNative ? matchingNative.length + (copilotMatches ? 1 : 0) : 0;
  const visibleTmuxCount = showTmux ? entries.length + liveUnwatched.length : 0;
  const matchingCount = visibleNativeCount + (showTmux ? liveWorkers.length : 0);

  return html`
    <details class="worker-panel" open>
      <summary class="worker-panel-header">
        <div>
          <div class="worker-panel-title">
            ${host._showClosedNative ? 'Sessions (Active + Closed)' : 'Active Sessions'} ·
            ${matchingCount} matching
          </div>
          <div class="worker-panel-hint">
            Browse active native conversations and tmux terminals. Tile native sessions inline next
            to terminals, pin to the sidebar, or collapse this list for more room.
          </div>
        </div>
      </summary>
      ${showTmux ? renderWorkerReadStatus(host) : nothing}
      ${renderWorkerFilterRow(host, {
        showNative,
        showTmux,
        nativeCount,
        tmuxCount,
        closedNativeCount: closedNative.length,
        counts,
      })}
      ${host._workerListError ? html`<div class="worker-error">${host._workerListError}</div>` : ''}
      ${host._endSessionError
        ? html`<div class="worker-error" role="alert">${host._endSessionError}</div>`
        : ''}
      <div class="worker-list">
        ${visibleNativeCount === 0 && visibleTmuxCount === 0
          ? html`<div class="worker-empty">${sessionsEmptyMessage(host._transportFilter)}</div>`
          : ''}
        ${showNative && copilotMatches && host._copilotSession
          ? renderPinnedCopilotCard(host, host._copilotSession)
          : nothing}
        ${showNative
          ? repeat(
              matchingNative,
              (session) => `${session.executionNodeId}:${session.id}`,
              (session) => renderNativeSessionCard(host, session),
            )
          : nothing}
        ${showTmux
          ? repeat(
              entries,
              (entry) => encodeWorkerTerminalRef(entry.ref),
              (entry) => renderWatchEntry(host, entry),
            )
          : nothing}
        ${showTmux
          ? repeat(
              liveUnwatched,
              (worker) => encodeWorkerTerminalRef(worker.ref),
              (worker) => renderLiveWorker(host, worker),
            )
          : nothing}
      </div>
    </details>
  `;
}
