import { html, nothing } from 'lit';
import { repeat } from 'lit/directives/repeat.js';

import { sourceObservationAge } from '@farmslot/protocol';

import { gateway } from '../../../gateway-client.js';
import { renderChatGlyph } from '../../shared/chat-icon.js';
import { heldDataIsSaved } from '../../shared/resource-query-controller.js';
import {
  encodeWorkerTerminalRef,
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
  toggleSessionsCatalog,
} from './pane-actions-controller.js';
import {
  renderNativeSessionTree,
  renderSessionGroupPicker,
  SESSION_SEARCH_HINT,
} from './session-tree-renderers.js';
import type { TerminalSplitViewHost } from './types.js';
import {
  renderAttentionRunCard,
  renderLiveWorker,
  renderPinnedCopilotCard,
  renderWatchEntry,
} from './worker-card-renderers.js';

const SESSIONS_TOGGLE_TOOLTIP =
  'Browse active Farmslot Chat conversations and tmux terminals. Tile Farmslot Chat sessions inline next to terminals, pin to the sidebar, or collapse this list for more room.';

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
  if (transport === 'native') return showNative ? `Chat ${nativeCount}` : 'Chat';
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

interface StatePill {
  filter: Exclude<SessionAttentionFilter, 'all' | 'attention'>;
  /** Chip and dot style. */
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
    class="sessions-status-chip ${pill.tone} ${pressed ? 'active' : ''}"
    data-testid=${`sessions-chip-${pill.filter === 'working' ? 'running' : pill.filter}`}
    aria-pressed=${pressed ? 'true' : 'false'}
    title=${pill.title}
    @click=${() => toggleAttentionFilter(host, pill.filter)}
  >
    <span class="attention-dot ${pill.tone}" aria-hidden="true"></span>
    ${pill.label} (${count})
  </button>`;
}

function renderHealthChips(
  host: TerminalSplitViewHost,
  summary: SessionsAttentionSummary,
  readErrorSummary: string | undefined,
  isDrawerOpen: boolean,
) {
  return html`
    <div class="sessions-health-chips">
      ${!isDrawerOpen && readErrorSummary
        ? html`<button
            type="button"
            class="sessions-status-chip error"
            data-testid="sessions-bar-error"
            title=${readErrorSummary}
            @click=${() => toggleSessionsCatalog(host, false)}
          >
            <span aria-hidden="true">!</span>
            Read error
          </button>`
        : nothing}
      ${STATE_PILLS.map((pill) => renderStatePill(host, pill, summary[pill.count]))}
    </div>
  `;
}

const ALERT_DETAIL_MAX_CHARS = 36;

function truncateAlertReason(text: string, maxChars = ALERT_DETAIL_MAX_CHARS): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

function alertChipDetail(item: SessionAlertItem): string | undefined {
  const detail = item.status.detail?.replace(/\s+/g, ' ').trim();
  if (!detail) return undefined;
  const label = item.status.label.replace(/\s+/g, ' ').trim();
  if (detail.toLowerCase() === label.toLowerCase()) return undefined;
  return detail;
}

function alertChipText(item: SessionAlertItem): string {
  const base = `${item.title} · ${item.status.label}`;
  const detail = alertChipDetail(item);
  return detail ? `${base} — ${truncateAlertReason(detail)}` : base;
}

function alertChipTitle(item: SessionAlertItem): string {
  const detail = alertChipDetail(item);
  return detail
    ? `${item.title} · ${item.status.label} — ${detail} (click to tile)`
    : `${item.title} · ${item.status.label} (click to tile)`;
}

function renderAlertStrip(host: TerminalSplitViewHost, alerts: readonly SessionAlertItem[]) {
  if (alerts.length === 0) return nothing;
  return html`
    <div class="sessions-alert-strip" data-testid="sessions-alert-strip">
      ${repeat(
        alerts,
        (item) => item.id,
        (item) => html`
          <button
            type="button"
            class="sessions-alert-chip ${item.status.kind}"
            data-alert-id=${item.id}
            title=${alertChipTitle(item)}
            @click=${() => openAlertItem(host, item)}
          >
            <span aria-hidden="true">${item.status.kind === 'needs-input' ? '✋' : '⚠'}</span>
            <span>${alertChipText(item)}</span>
          </button>
        `,
      )}
    </div>
  `;
}

function renderWorkerFilterRow(
  host: TerminalSplitViewHost,
  opts: {
    showNative: boolean;
    showTmux: boolean;
    nativeCount: number;
    tmuxCount: number;
    closedNativeCount: number;
    attentionCount: number;
    counts: Record<WorkerPaneFilter, number>;
  },
) {
  return html`
    <div class="worker-filter-row">
      ${(['all', 'native', 'tmux'] as SessionTransportFilter[]).map(
        (transport) => html`
          <button
            class="worker-filter-btn ${host._transportFilter === transport ? 'active' : ''}"
            data-testid=${`sessions-transport-${transport}`}
            @click=${() => setTransportFilter(host, transport)}
          >
            ${transport === 'native' ? renderChatGlyph(11) : nothing}${transportButtonLabel(
              transport,
              opts.showNative,
              opts.nativeCount,
              opts.tmuxCount,
            )}
          </button>
        `,
      )}
      ${opts.attentionCount > 0
        ? html`<button
            type="button"
            class="worker-filter-btn attention ${host._attentionFilter === 'attention'
              ? 'active'
              : ''}"
            data-testid="sessions-filter-attention"
            aria-pressed=${host._attentionFilter === 'attention' ? 'true' : 'false'}
            @click=${() => toggleAttentionFilter(host, 'attention')}
          >
            Attention (${opts.attentionCount})
          </button>`
        : nothing}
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

function renderCatalogDrawer(host: TerminalSplitViewHost, view: CatalogViewData) {
  const hasVisibleCards =
    (view.showNative && (view.copilotMatches || view.matchingNative.length > 0)) ||
    (view.showTmux &&
      (view.visibleWatchEntries.length > 0 || view.visibleLiveUnwatched.length > 0)) ||
    view.matchingAttentionRuns.length > 0;

  return html`
    <div id="sessions-catalog-drawer" class="sessions-drawer" data-testid="sessions-catalog-drawer">
      ${view.showTmux ? renderWorkerReadStatus(host) : nothing}
      ${renderWorkerFilterRow(host, {
        showNative: view.showNative,
        showTmux: view.showTmux,
        nativeCount: view.nativeCount,
        tmuxCount: view.tmuxCount,
        closedNativeCount: view.closedNativeCount,
        attentionCount: view.summary.attentionCount,
        counts: view.counts,
      })}
      ${view.showNative ? renderSessionGroupPicker(host) : nothing}
      ${host._workerListError ? html`<div class="worker-error">${host._workerListError}</div>` : ''}
      ${host._endSessionError
        ? html`<div class="worker-error" role="alert">${host._endSessionError}</div>`
        : ''}
      <div class="worker-list">
        ${!hasVisibleCards
          ? html`<div class="worker-empty">${sessionsEmptyMessage(host._transportFilter)}</div>`
          : ''}
        ${repeat(
          view.matchingAttentionRuns,
          ({ run }) => `attention-run:${run.id}`,
          ({ run, attention }) => renderAttentionRunCard(host, run, attention),
        )}
        ${view.showNative && view.copilotMatches && host._copilotSession
          ? renderPinnedCopilotCard(host, host._copilotSession, view.copilotAttention)
          : nothing}
        ${view.showNative
          ? renderNativeSessionTree(host, view.matchingNative, view.nativeRanked)
          : nothing}
        ${view.showTmux
          ? repeat(
              view.visibleWatchEntries,
              (entry) => encodeWorkerTerminalRef(entry.ref),
              (entry) => renderWatchEntry(host, entry),
            )
          : nothing}
        ${view.showTmux
          ? repeat(
              view.visibleLiveUnwatched,
              (worker) => encodeWorkerTerminalRef(worker.ref),
              (worker) => renderLiveWorker(host, worker),
            )
          : nothing}
      </div>
    </div>
  `;
}

export function renderWorkerPanel(host: TerminalSplitViewHost) {
  const view = collectCatalogViewData(host);
  const labelPrefix = host._showClosedNative ? 'Sessions (Active + Closed)' : 'Sessions';
  const countText = view.isFiltered
    ? `${view.matchingCount}/${view.totalCount}`
    : `${view.totalCount}`;

  return html`
    <section class="worker-panel" data-catalog-expanded=${view.isDrawerOpen ? 'true' : 'false'}>
      <div class="sessions-bar">
        <button
          type="button"
          class="sessions-catalog-toggle"
          data-testid="sessions-catalog-toggle"
          aria-expanded=${view.isDrawerOpen ? 'true' : 'false'}
          aria-controls=${view.isDrawerOpen ? 'sessions-catalog-drawer' : nothing}
          title=${SESSIONS_TOGGLE_TOOLTIP}
          @click=${() => toggleSessionsCatalog(host, view.isDrawerOpen)}
        >
          <span class="sessions-toggle-caret" aria-hidden="true"
            >${view.isDrawerOpen ? '▾' : '▸'}</span
          >
          <span class="worker-panel-title">${labelPrefix} · ${countText}</span>
        </button>
        <input
          class="worker-search"
          type="search"
          aria-label="Search sessions"
          placeholder="Search sessions, pr:, ticket:, branch:, repo:, prompt:, state:…"
          title=${SESSION_SEARCH_HINT}
          data-testid="sessions-search"
          .value=${host._workerSearch}
          @input=${(event: Event) => {
            host._workerSearch = (event.target as HTMLInputElement).value;
          }}
        />
        ${renderHealthChips(host, view.summary, view.readErrorSummary, view.isDrawerOpen)}
      </div>
      ${view.isDrawerOpen
        ? renderCatalogDrawer(host, view)
        : renderAlertStrip(host, view.summary.untiledAlerts)}
    </section>
  `;
}
