// The `#sessions` left rail: view tabs, one compact filter bar, and the session directory beside
// a resizable splitter. Collapsed, it shrinks to a slim strip that still surfaces alerts.
import { html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import {
  SESSION_GROUP_LABELS,
  SESSION_GROUP_MODES,
  type SessionGroupMode,
  sourceObservationAge,
} from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { heldDataIsSaved } from '../../shared/resource-query-controller.js';
import {
  sessionsEmptyMessage,
  type SessionTransportFilter,
  type WorkerPaneFilter,
} from '../split-view-model.js';

import type {
  SessionAlertItem,
  SessionAttentionFilter,
  SessionsAttentionSummary,
} from './attention-model.js';
import { type CatalogViewData, collectCatalogViewData } from './catalog-view-model.js';
import {
  openAlertItem,
  setTransportFilter,
  setWorkerPaneFilter,
  toggleAttentionFilter,
} from './pane-actions-controller.js';
import {
  currentRailMaxWidth,
  handleRailSplitterKey,
  renderedRailWidth,
  resetRailWidth,
  setRailCollapsed,
  startRailDrag,
} from './rail-controller.js';
import { RAIL_MIN_WIDTH } from './rail-layout.js';
import { buildSessionDirectory, type SessionDirectory } from './session-directory-model.js';
import { renderSessionDirectory } from './session-directory-renderers.js';
import { renderAttentionRunRow, renderPinnedCopilotRow } from './session-row-renderers.js';
import { SESSION_SEARCH_HINT } from './session-tree-renderers.js';
import type { TerminalSplitViewHost } from './types.js';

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
      ? html`<div class="rail-note" data-worker-inventory-freshness="stale">
          Saved workers, ${sourceObservationAge(state.observedAt)}. Session actions wait for a
          current read.
        </div>`
      : nothing}
    ${state.status === 'unsupported'
      ? html`<div class="rail-note">Worker updates are unavailable on this gateway.</div>`
      : nothing}
    ${error
      ? html`<div class="worker-error" role="alert" data-worker-inventory-error>
          ${error}
          <button
            type="button"
            class="rail-pill"
            ?disabled=${gateway.connectionState !== 'connected'}
            @click=${() => host.workerQuery.retry()}
          >
            Retry reading workers
          </button>
        </div>`
      : nothing}
  `;
}

interface StatePill {
  filter: Exclude<SessionAttentionFilter, 'all' | 'attention'>;
  tone: string;
  label: string;
  title: string;
  count: 'needsInputCount' | 'stalledCount' | 'runningCount' | 'activeCount' | 'idleCount';
}

const STATE_PILLS: readonly StatePill[] = [
  {
    filter: 'needs-input',
    tone: 'needs-input',
    label: 'Needs input',
    title: 'Show sessions waiting for input, approval, or decision',
    count: 'needsInputCount',
  },
  {
    filter: 'stalled',
    tone: 'stalled',
    label: 'Stalled',
    title: 'Show stalled or stale sessions',
    count: 'stalledCount',
  },
  {
    filter: 'working',
    tone: 'running',
    label: 'Running',
    title: 'Show sessions working right now',
    count: 'runningCount',
  },
  {
    filter: 'active',
    tone: 'active-state',
    label: 'Active',
    title: 'Show every session that is running, stalled, or needs input',
    count: 'activeCount',
  },
  {
    filter: 'idle',
    tone: 'idle',
    label: 'Idle',
    title: 'Show open sessions with nothing in progress',
    count: 'idleCount',
  },
];

/** A pill at zero hides, unless it is the filter in force: that one must stay to be cleared. */
function renderStatePill(host: TerminalSplitViewHost, pill: StatePill, count: number) {
  const pressed = host._attentionFilter === pill.filter;
  if (count === 0 && !pressed) return nothing;
  return html`<button
    type="button"
    class="rail-pill state ${pill.tone} ${pressed ? 'active' : ''}"
    data-testid=${`sessions-chip-${pill.filter === 'working' ? 'running' : pill.filter}`}
    aria-pressed=${pressed ? 'true' : 'false'}
    aria-label=${`${pill.label} ${count}: ${pill.title}`}
    data-tooltip=${pill.title}
    data-tooltip-pos="bottom-start"
    @click=${() => toggleAttentionFilter(host, pill.filter)}
  >
    <span class="dir-dot ${pill.tone}" aria-hidden="true"></span>${pill.label} ${count}
  </button>`;
}

const GROUP_MODE_TOOLTIP: Readonly<Record<SessionGroupMode, string>> = {
  hierarchy: 'Group sessions by parent-child hierarchy',
  project: 'Group sessions by repository',
  work: 'Group sessions by PR or work item',
  flat: 'Flat list of all sessions',
};

function renderViewTabs(host: TerminalSplitViewHost) {
  return html`<div class="rail-tabs">
    <div class="rail-tab-group" role="group" aria-label="Group sessions">
      ${SESSION_GROUP_MODES.map(
        (mode) =>
          html`<button
            type="button"
            class="rail-tab ${host._sessionGroup === mode ? 'active' : ''}"
            aria-pressed=${host._sessionGroup === mode ? 'true' : 'false'}
            aria-label=${GROUP_MODE_TOOLTIP[mode]}
            data-tooltip=${GROUP_MODE_TOOLTIP[mode]}
            data-tooltip-pos=${mode === 'hierarchy' ? 'bottom-start' : 'bottom'}
            data-testid=${`sessions-group-${mode}`}
            @click=${() => {
              host._sessionGroup = mode;
            }}
          >
            ${SESSION_GROUP_LABELS[mode]}
          </button>`,
      )}
    </div>
    <button
      type="button"
      class="rail-icon-btn"
      data-testid="sessions-catalog-toggle"
      aria-expanded="true"
      aria-controls="sessions-catalog-drawer"
      aria-label="Collapse sessions rail"
      data-tooltip="Collapse sessions rail"
      data-tooltip-pos="bottom-end"
      @click=${() => setRailCollapsed(host, true)}
    >
      «
    </button>
  </div>`;
}

const TRANSPORT_LABEL: Readonly<Record<SessionTransportFilter, string>> = {
  all: 'All sources',
  native: 'Chat',
  tmux: 'Tmux',
};

const TMUX_SCOPE_LABEL: Readonly<Record<WorkerPaneFilter, string>> = {
  adhoc: 'Unmanaged',
  farmslot: 'Farmslot',
  all: 'All tmux',
};

function renderSourceFilters(host: TerminalSplitViewHost, view: CatalogViewData) {
  const transportCount = { all: view.nativeCount + view.tmuxCount, native: view.nativeCount };
  return html`<div class="rail-filter-row">
    <select
      class="rail-select"
      aria-label="Session source"
      data-testid="sessions-source"
      .value=${host._transportFilter}
      @change=${(event: Event) => {
        const value = (event.target as HTMLSelectElement).value;
        if (value === 'all' || value === 'native' || value === 'tmux') {
          setTransportFilter(host, value);
        }
      }}
    >
      ${(['all', 'native', 'tmux'] as const).map(
        (transport) =>
          html`<option value=${transport} ?selected=${host._transportFilter === transport}>
            ${TRANSPORT_LABEL[transport]}
            ${transport === 'tmux' ? view.tmuxCount : transportCount[transport]}
          </option>`,
      )}
    </select>
    ${view.showTmux
      ? html`<select
          class="rail-select"
          aria-label="Tmux scope"
          data-testid="sessions-tmux-scope"
          .value=${host._workerPaneFilter}
          @change=${(event: Event) => {
            const value = (event.target as HTMLSelectElement).value;
            if (value === 'adhoc' || value === 'farmslot' || value === 'all') {
              setWorkerPaneFilter(host, value);
            }
          }}
        >
          ${(['adhoc', 'farmslot', 'all'] as const).map(
            (scope) =>
              html`<option value=${scope} ?selected=${host._workerPaneFilter === scope}>
                ${TMUX_SCOPE_LABEL[scope]} ${view.counts[scope]}
              </option>`,
          )}
        </select>`
      : nothing}
    ${view.showNative && view.closedNativeCount > 0
      ? html`<button
          type="button"
          class="rail-pill ${host._showClosedNative ? 'active' : ''}"
          aria-pressed=${host._showClosedNative ? 'true' : 'false'}
          aria-label=${`Closed ${view.closedNativeCount}: ${host._showClosedNative ? 'Hide closed chat sessions' : 'Show closed chat sessions'}`}
          data-tooltip=${host._showClosedNative
            ? 'Hide closed chat sessions'
            : 'Show closed chat sessions'}
          data-tooltip-pos="bottom"
          data-testid="sessions-toggle-closed"
          @click=${() => {
            host._showClosedNative = !host._showClosedNative;
          }}
        >
          Closed ${view.closedNativeCount}
        </button>`
      : nothing}
  </div>`;
}

function renderIdleShellToggle(host: TerminalSplitViewHost, hidden: number) {
  const hiding = !host._showIdleShells;
  const tooltip = hiding
    ? `Idle tmux shells are hidden${hidden ? ` (${hidden})` : ''}. Click to show them.`
    : 'Hide unstarred, untiled tmux shells with nothing running';
  return html`<button
    type="button"
    class="rail-pill idle-shells ${hiding ? 'active' : ''}"
    aria-pressed=${hiding ? 'true' : 'false'}
    data-testid="sessions-hide-idle-shells"
    aria-label=${`Hide idle shells${hiding && hidden ? ` (${hidden})` : ''}: ${tooltip}`}
    data-tooltip=${tooltip}
    data-tooltip-pos="bottom-start"
    @click=${() => {
      host._showIdleShells = hiding;
    }}
  >
    Hide idle shells${hiding && hidden ? html` <span class="rail-count">${hidden}</span>` : nothing}
  </button>`;
}

function renderControls(
  host: TerminalSplitViewHost,
  view: CatalogViewData,
  directory: SessionDirectory,
) {
  // Hidden idle shells are part of the match set; the count reports what the rail shows.
  const shown = view.matchingCount - directory.hiddenIdleShells;
  const countText =
    view.isFiltered || directory.hiddenIdleShells ? `${shown}/${view.totalCount}` : `${shown}`;
  return html`<div class="rail-controls">
    <div class="rail-search-row">
      <input
        class="rail-search"
        type="search"
        aria-label="Search sessions"
        placeholder="Search name, repo, pr:, branch:, state:…"
        title=${SESSION_SEARCH_HINT}
        data-testid="sessions-search"
        .value=${host._workerSearch}
        @input=${(event: Event) => {
          host._workerSearch = (event.target as HTMLInputElement).value;
        }}
      />
      <span
        class="rail-total"
        data-testid="sessions-count"
        data-tooltip="Shown / total sessions"
        data-tooltip-pos="bottom-end"
        >Sessions · ${countText}</span
      >
    </div>
    ${renderSourceFilters(host, view)}
    <div class="rail-filter-row">
      ${view.readErrorSummary
        ? html`<span
            class="rail-pill error"
            role="img"
            data-testid="sessions-bar-error"
            data-tooltip=${view.readErrorSummary}
            data-tooltip-pos="bottom-start"
            aria-label=${`Read error: ${view.readErrorSummary}`}
            >! Read error</span
          >`
        : nothing}
      ${STATE_PILLS.map((pill) => renderStatePill(host, pill, view.summary[pill.count]))}
      ${view.showTmux ? renderIdleShellToggle(host, directory.hiddenIdleShells) : nothing}
    </div>
  </div>`;
}

function renderRailBody(
  host: TerminalSplitViewHost,
  view: CatalogViewData,
  directory: SessionDirectory,
) {
  const pinnedCopilot = view.showNative && view.copilotMatches && host._copilotSession;
  const empty =
    directory.entryCount === 0 && !pinnedCopilot && view.matchingAttentionRuns.length === 0;
  return html`<div
    id="sessions-catalog-drawer"
    class="rail-body"
    data-testid="sessions-catalog-drawer"
  >
    ${view.showTmux ? renderWorkerReadStatus(host) : nothing}
    ${host._workerListError ? html`<div class="worker-error">${host._workerListError}</div>` : ''}
    ${host._endSessionError
      ? html`<div class="worker-error" role="alert">${host._endSessionError}</div>`
      : ''}
    ${host._sessionSearch.error
      ? html`<div class="worker-error" role="alert" data-testid="sessions-search-error">
          ${host._sessionSearch.error}
        </div>`
      : nothing}
    ${repeat(
      view.matchingAttentionRuns,
      ({ run }) => `attention-run:${run.id}`,
      ({ run, attention }) => renderAttentionRunRow(host, run, attention),
    )}
    ${pinnedCopilot ? renderPinnedCopilotRow(host, pinnedCopilot, view.copilotAttention) : nothing}
    ${renderSessionDirectory(host, directory)}
    ${empty
      ? html`<div class="rail-empty">${sessionsEmptyMessage(host._transportFilter)}</div>`
      : nothing}
    ${directory.hiddenIdleShells > 0
      ? html`<button
          type="button"
          class="rail-reveal"
          data-testid="sessions-show-idle-shells"
          @click=${() => {
            host._showIdleShells = true;
          }}
        >
          ${directory.hiddenIdleShells} idle
          ${directory.hiddenIdleShells === 1 ? 'shell' : 'shells'} hidden · Show
        </button>`
      : nothing}
  </div>`;
}

function renderSplitter(host: TerminalSplitViewHost) {
  return html`<div
    class="rail-splitter"
    role="separator"
    tabindex="0"
    aria-orientation="vertical"
    aria-label="Resize sessions rail"
    aria-controls="sessions-rail"
    aria-valuemin=${RAIL_MIN_WIDTH}
    aria-valuemax=${currentRailMaxWidth(host)}
    aria-valuenow=${renderedRailWidth(host)}
    data-testid="sessions-rail-splitter"
    title="Drag to resize. Double-click or Enter resets; arrow keys step."
    @pointerdown=${(event: PointerEvent) => startRailDrag(host, event)}
    @dblclick=${() => resetRailWidth(host)}
    @keydown=${(event: KeyboardEvent) => handleRailSplitterKey(host, event)}
  ></div>`;
}

function alertTitle(item: SessionAlertItem): string {
  const detail = item.status.detail?.replace(/\s+/g, ' ').trim();
  const reason =
    detail && detail.toLowerCase() !== item.status.label.toLowerCase() ? ` — ${detail}` : '';
  return `${item.title} · ${item.status.label}${reason} (click to tile)`;
}

function renderCollapsedRail(host: TerminalSplitViewHost, summary: SessionsAttentionSummary) {
  return html`<aside
    id="sessions-rail"
    class="sessions-rail collapsed"
    aria-label="Sessions"
    data-testid="sessions-rail"
  >
    <button
      type="button"
      class="rail-icon-btn"
      data-testid="sessions-catalog-toggle"
      aria-expanded="false"
      aria-label="Show sessions rail"
      data-tooltip="Show sessions rail"
      data-tooltip-pos="right"
      @click=${() => setRailCollapsed(host, false)}
    >
      »
    </button>
    ${summary.needsInputCount
      ? html`<span
          class="rail-strip-count needs-input"
          aria-label=${`${summary.needsInputCount} need input`}
          data-tooltip=${`${summary.needsInputCount} need input`}
          data-tooltip-pos="right"
          >${summary.needsInputCount}</span
        >`
      : nothing}
    ${repeat(
      summary.untiledAlerts,
      (item) => item.id,
      (item) => {
        const tooltip = alertTitle(item);
        return html`<button
          type="button"
          class="rail-strip-alert ${item.status.kind}"
          data-alert-id=${item.id}
          data-tooltip=${tooltip}
          data-tooltip-pos="right"
          aria-label=${tooltip}
          @click=${() => openAlertItem(host, item)}
        >
          <span class="dir-dot ${item.status.kind}" aria-hidden="true"></span>
        </button>`;
      },
    )}
  </aside>`;
}

export function renderSessionsRail(host: TerminalSplitViewHost) {
  const view = collectCatalogViewData(host);
  if (host._railCollapsed) return renderCollapsedRail(host, view.summary);
  const directory = buildSessionDirectory({
    group: host._sessionGroup,
    matchingNative: view.showNative ? view.matchingNative : [],
    nativeRanked: view.nativeRanked,
    tmuxSessions: view.showTmux ? view.tmuxSessions : [],
    runs: host._runs,
    openWorkers: host._selectedWorkers,
    // A search looks through idle shells too, so a match is never hidden.
    showIdleShells: host._showIdleShells || host._workerSearch.trim().length > 0,
  });
  return html`<aside
      id="sessions-rail"
      class="sessions-rail"
      aria-label="Sessions"
      data-testid="sessions-rail"
    >
      ${renderViewTabs(host)} ${renderControls(host, view, directory)}
      ${renderRailBody(host, view, directory)}
    </aside>
    ${renderSplitter(host)}`;
}
