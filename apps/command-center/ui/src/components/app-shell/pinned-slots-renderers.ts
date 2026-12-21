import { html, nothing } from 'lit';
import { guard } from 'lit/directives/guard.js';
import { repeat } from 'lit/directives/repeat.js';

import type { NativeSessionInfo } from '@farmslot/protocol';

import {
  COPILOT_PIN_KEY,
  type PinnedNativeSessionPreference,
  type PinnedWorkspacePreference,
} from '../../utils/pinned-slots.js';
import {
  normalizeShellHashPath,
  type PinnedNativeSessionDisplay,
  resolvePinnedNativeSessionDisplay,
} from '../app-shell-nav-model.js';
import { renderChatGlyph } from '../shared/chat-icon.js';
import { renderRunTitle } from '../shared/run-title.js';

import type { Lane } from './pinned-slots-lanes.js';
import {
  type PinnedNavItem,
  type PinnedSlotViewHost,
  resolvePinnedSlotShortcutView,
  resolvePinnedWorkspacesNav,
} from './pinned-slots-model.js';
import type { AppShellHost } from './types.js';

interface PinnedSidebarExtras {
  reorder: typeof import('./pinned-slots-reorder.js');
  lanes: typeof import('./pinned-slots-lanes.js');
  status: typeof import('./pinned-slots-status.js');
}
let extras: PinnedSidebarExtras | undefined;
let extrasLoad: Promise<void> | undefined;

/**
 * Reorder, child-lane badges and worker-read notices stay off the cold-start chunk: the pinned list
 * loads them on its first render with saved pins and re-renders when they arrive. A failed load
 * retries on a later render.
 */
export function loadPinnedSidebarExtras(host: Pick<AppShellHost, 'requestUpdate'>): Promise<void> {
  extrasLoad ??= Promise.all([
    import('./pinned-slots-reorder.js'),
    import('./pinned-slots-lanes.js'),
    import('./pinned-slots-status.js'),
  ])
    .then(([reorder, lanes, status]) => {
      extras = { reorder, lanes, status };
      host.requestUpdate();
    })
    .finally(() => {
      if (!extras) extrasLoad = undefined;
    });
  return extrasLoad;
}

const NO_LANE_LIST: readonly Lane[] = [];

/** A × click's write; the pin edit module is shared with pin buttons and loads on first use. */
function unpinFromSidebar(pin: PinnedWorkspacePreference | typeof COPILOT_PIN_KEY): void {
  void import('../../utils/pinned-slots-edit.js').then((edit) =>
    pin === COPILOT_PIN_KEY ? edit.setCopilotSidebarPinned(false) : edit.unpinWorkspace(pin),
  );
}

/** Child lanes under a pinned session; none until the lanes module has loaded. */
function pinnedChildLanes(
  sessions: ReadonlyMap<string, NativeSessionInfo>,
  executionNodeId: string,
  sessionId: string,
): readonly Lane[] {
  return extras?.lanes.pinnedChildLanes(sessions, executionNodeId, sessionId) ?? NO_LANE_LIST;
}

/**
 * `page` only when the pin's link leads to the open route; a slot highlighted because its run
 * detail is open is the current item, not the current page. Read from the shell route, not the raw
 * hash, so `#chat` matches `#native` and the guarded render sees the change.
 */
export function pinnedAriaCurrent(selected: boolean, href: string, route: string) {
  if (!selected) return nothing;
  return normalizeShellHashPath(href.slice(1).split('?')[0]).split('/')[0] === route
    ? 'page'
    : 'true';
}

type PinnedNativeSessionHost = Pick<
  AppShellHost,
  | 'requestUpdate'
  | 'pinnedNativeSessionsByKey'
  | 'pinnedCopilotSession'
  | 'route'
  | 'nativeSessionParam'
  | 'nativeNodeParam'
>;

export function renderPinnedNativeSessionShortcut(
  host: PinnedNativeSessionHost,
  pin: PinnedNativeSessionPreference,
) {
  const view = resolvePinnedNativeSessionDisplay(pin, {
    nativeSessions: host.pinnedNativeSessionsByKey,
    copilotSession: host.pinnedCopilotSession,
    route: host.route,
    nativeSessionParam: host.nativeSessionParam,
    nativeNodeParam: host.nativeNodeParam,
  });
  return renderPinnedSessionCard(view, host.route, pin, pin.nativeSessionId, {
    lanes: pinnedChildLanes(
      host.pinnedNativeSessionsByKey,
      pin.executionNodeId,
      pin.nativeSessionId,
    ),
    onToggle: () => host.requestUpdate(),
  });
}

const NO_LANES = { lanes: NO_LANE_LIST, onToggle: () => undefined };

/** Co-Pilot lanes hang off whichever native session the runtime currently drives. */
function copilotLanes(
  host: Pick<AppShellHost, 'pinnedCopilotSession' | 'pinnedNativeSessionsByKey' | 'requestUpdate'>,
) {
  const target = host.pinnedCopilotSession?.nativeSession;
  if (!target?.sessionId) return NO_LANES;
  return {
    lanes: pinnedChildLanes(
      host.pinnedNativeSessionsByKey,
      target.executionNodeId ?? 'local',
      target.sessionId,
    ),
    onToggle: () => host.requestUpdate(),
  };
}

/** Shared card for pinned chats and the Co-Pilot shortcut; `pin` names what its × unpins. */
export function renderPinnedSessionCard(
  view: PinnedNativeSessionDisplay,
  route: string,
  pin: PinnedNativeSessionPreference | typeof COPILOT_PIN_KEY | null,
  key: string,
  children: { lanes: readonly Lane[]; onToggle: () => void } = NO_LANES,
) {
  const ariaCurrent = pinnedAriaCurrent(view.selected, view.href, route);
  return guard(
    [
      pin ?? key,
      children.lanes,
      extras?.lanes.pinnedLaneDisclosure(key),
      extras?.lanes.pinnedLaneClock(key),
      ariaCurrent,
      view.displayLabel,
      view.summary,
      view.statusLabel,
      view.statusColor,
      view.needsAttention,
      view.badge,
      view.href,
      view.selected,
      view.title,
    ],
    () => html`
      <div class="fa-active-run-wrap" data-pinned-native-session=${key}>
        <a
          class="fa-active-run ${view.selected ? 'active' : ''}"
          draggable="false"
          aria-current=${ariaCurrent}
          href=${view.href}
          title=${view.title}
        >
          <div class="fa-active-run-top">
            <span class="fa-active-run-ticket">${view.displayLabel}</span>
            <span
              class="fa-active-run-flow"
              style=${view.isCopilot
                ? '--flow-color:#818cf8'
                : '--flow-color:#34d399;display:inline-flex;align-items:center;gap:3px'}
              >${view.isCopilot ? nothing : renderChatGlyph(9)}${view.badge}</span
            >
          </div>
          <div class="fa-active-run-summary">${view.summary}</div>
          <div class="fa-active-run-meta">
            <span
              class="fa-active-run-worker"
              style="--worker-color:${view.statusColor}"
              title=${`Session status: ${view.statusLabel}`}
            >
              <span class="fa-active-run-worker-dot"></span>${view.statusLabel}
            </span>
            <span>${view.executionNodeId}</span>
          </div>
        </a>
        ${extras?.lanes.renderPinnedChildLanes(key, children.lanes, children.onToggle) ?? nothing}
        ${pin
          ? html`<button
              class="fa-active-run-unpin"
              title=${`Unpin ${view.displayLabel}`}
              aria-label=${`Unpin ${view.displayLabel}`}
              @click=${(event: Event) => {
                event.preventDefault();
                event.stopPropagation();
                unpinFromSidebar(pin);
              }}
            >
              ×
            </button>`
          : nothing}
      </div>
    `,
  );
}

export function renderPinnedSlotShortcut(
  host: PinnedNativeSessionHost & PinnedSlotViewHost,
  pin: PinnedWorkspacePreference,
) {
  if ('nativeSessionId' in pin) {
    return renderPinnedNativeSessionShortcut(host, pin);
  }
  const view = resolvePinnedSlotShortcutView(host, pin);
  const ariaCurrent = pinnedAriaCurrent(view.selected, view.href, host.route);
  return guard(
    [
      pin,
      ariaCurrent,
      view.slotId,
      view.runId,
      view.run,
      view.selected,
      view.displayLabel,
      view.needsAttention,
      view.workerStatus,
      view.statusColor,
      view.machine,
      view.href,
      view.slot?.phase,
      view.slot?.branch,
      Boolean(view.worker),
      view.worker?.status.source,
      view.worker?.status.confidence,
      view.workerTitle,
    ],
    () => html`
      <div class="fa-active-run-wrap">
        <a
          class="fa-active-run ${view.selected ? 'active' : ''}"
          draggable="false"
          aria-current=${ariaCurrent}
          href=${view.href}
          title=${`${view.slotId ?? view.runId}${pin.label ? ` · ${pin.label}` : ''}${view.run ? ` · ${view.run.ticketOrPr}` : ''}`}
        >
          <div class="fa-active-run-top">
            <span class="fa-active-run-ticket">${view.displayLabel}</span>
            ${view.machine || pin.label
              ? html`<span class="fa-active-run-flow" style="--flow-color:#94a3b8"
                  >${view.machine}</span
                >`
              : nothing}
          </div>
          <div class="fa-active-run-summary">
            ${view.run
              ? renderRunTitle(view.run)
              : view.slot?.branch ||
                (view.runId ? 'Saved review workspace' : 'Slot not in current fleet')}
          </div>
          <div class="fa-active-run-meta">
            <span
              class="fa-active-run-worker"
              style="--worker-color:${view.statusColor}"
              title=${view.runId ? `Run status: ${view.workerStatus}` : view.workerTitle}
            >
              <span class="fa-active-run-worker-dot"></span>${view.workerStatus}
            </span>
            ${view.worker
              ? html`<span>${view.worker.status.source}/${view.worker.status.confidence}</span>`
              : nothing}
            ${view.slot?.phase ? html`<span>${view.slot.phase}</span>` : nothing}
            ${view.slot?.branch ? html`<span>${view.slot.branch}</span>` : nothing}
            ${view.run && !view.runId ? html`<span>${view.run.status}</span>` : nothing}
          </div>
          ${view.run
            ? html`<run-pipeline-mini
                class="fa-pinned-run-pipeline"
                .run=${view.run}
                .flowType=${view.run.flowType}
              ></run-pipeline-mini>`
            : nothing}
        </a>
        <button
          class="fa-active-run-unpin"
          title=${`Unpin ${view.displayLabel}`}
          aria-label=${`Unpin ${view.displayLabel}`}
          @click=${(event: Event) => {
            event.preventDefault();
            event.stopPropagation();
            unpinFromSidebar(pin);
          }}
        >
          ×
        </button>
      </div>
    `,
  );
}

/** Child lanes' elapsed times tick only while a connected, unfolded pin has an active lane. */
export function syncPinnedLaneClock(
  host: PinnedNativeSessionHost & Pick<AppShellHost, 'connection'>,
  items: readonly PinnedNavItem[],
): void {
  const lanes = extras?.lanes;
  if (!lanes) return;
  const ticking =
    host.connection === 'connected' &&
    items.some((item) => {
      if ('copilot' in item) return lanes.needsLaneClock(item.key, copilotLanes(host).lanes);
      if (!('nativeSessionId' in item.pin)) return false;
      const { executionNodeId, nativeSessionId } = item.pin;
      return lanes.needsLaneClock(
        nativeSessionId,
        pinnedChildLanes(host.pinnedNativeSessionsByKey, executionNodeId, nativeSessionId),
      );
    });
  lanes.syncLaneClock(ticking, () => host.requestUpdate());
}

export function renderPinnedSlotsNav(host: AppShellHost) {
  if (!host._sidebarExpanded) {
    syncPinnedLaneClock(host, []);
    return nothing;
  }
  const nav = resolvePinnedWorkspacesNav(host, host.pinnedCopilotQuery.state.status === 'loading');
  syncPinnedLaneClock(host, nav.items);
  const keys = nav.items.map((item) => item.key);
  if ((keys.length > 0 || host.pinnedSlots.length > 0) && !extras)
    void loadPinnedSidebarExtras(host);
  const reorderable = keys.length > 1 && Boolean(extras);
  const reorder = (event: Event) => extras?.reorder.handlePinnedReorderEvent(event, keys);
  return html`
    <div
      class="fa-active-runs"
      aria-label="Pinned workspaces"
      @dragstart=${reorder}
      @dragover=${reorder}
      @drop=${reorder}
      @dragend=${reorder}
      @keydown=${reorder}
    >
      <div class="fa-active-runs-head">
        <span>Pinned workspaces</span>
        <span>${nav.countLabel}</span>
      </div>
      ${extras?.status.renderWorkerReadStatus(host) ?? nothing}
      ${nav.emptyLabel
        ? html`<div class="fa-active-runs-empty">${nav.emptyLabel}</div>`
        : repeat(
            nav.items,
            (item) => item.key,
            (item) =>
              html`<div
                class="fa-pinned-item"
                draggable=${reorderable ? 'true' : 'false'}
                data-pin-key=${item.key}
                title=${reorderable ? 'Drag, or Alt+Arrow keys, to reorder' : ''}
              >
                ${'copilot' in item
                  ? renderPinnedSessionCard(
                      item.copilot,
                      host.route,
                      COPILOT_PIN_KEY,
                      COPILOT_PIN_KEY,
                      copilotLanes(host),
                    )
                  : renderPinnedSlotShortcut(host, item.pin)}
              </div>`,
          )}
    </div>
  `;
}
