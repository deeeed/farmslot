import { html, nothing } from 'lit';
import { guard } from 'lit/directives/guard.js';
import { repeat } from 'lit/directives/repeat.js';

import {
  buildSessionControlPlaneView,
  type NativeSessionInfo,
  sessionControlPlaneKey,
  type SessionTreeNode,
} from '@farmslot/protocol';

import { gateway } from '../../gateway-client.js';
import { colors } from '../../styles/theme-tokens.js';
import {
  COPILOT_PIN_KEY,
  type PinnedNativeSessionPreference,
  type PinnedWorkspacePreference,
  setCopilotSidebarPinned,
  unpinWorkspace,
} from '../../utils/pinned-slots.js';
import {
  normalizeShellHashPath,
  type PinnedNativeSessionDisplay,
  pinnedWorkerReadError,
  resolvePinnedNativeSessionDisplay,
} from '../app-shell-nav-model.js';
import { renderChatGlyph } from '../shared/chat-icon.js';
import { renderRunTitle } from '../shared/run-title.js';

import {
  type PinnedSlotViewHost,
  resolvePinnedSlotShortcutView,
  resolvePinnedWorkspacesNav,
} from './pinned-slots-model.js';
import type { AppShellHost } from './types.js';

export function renderWorkerReadStatus(host: AppShellHost) {
  const state = host.workerObservation;
  if (
    !host.pinnedSlots.some((pin) => !('nativeSessionId' in pin)) ||
    !host.workerQuery.belongsToWorkspace
  ) {
    return nothing;
  }
  const error = pinnedWorkerReadError(state);
  return html`
    ${host.workerReadDelay.visible
      ? html`<p data-pinned-workers-freshness="stale">${host.workerReadDelay.visible.text}</p>`
      : nothing}
    ${state.status === 'unsupported'
      ? html`<p>Worker updates are unavailable on this gateway.</p>`
      : nothing}
    ${error
      ? html`<p role="alert" data-pinned-workers-error>
          ${error}
          <button
            ?disabled=${gateway.connectionState !== 'connected'}
            @click=${() => host.workerQuery.retry()}
          >
            Retry reading workers
          </button>
        </p>`
      : nothing}
  `;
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

// ADR-079 section 4: child-lane badge and expand toggle on pinned sessions.
type Lane = SessionTreeNode<NativeSessionInfo>;

const treeCache = new WeakMap<ReadonlyMap<string, NativeSessionInfo>, Map<string, Lane>>();
/** Sidebar-only disclosure state; a reload starts collapsed. */
const expandedPins = new Set<string>();

function indexTree(sessions: ReadonlyMap<string, NativeSessionInfo>): Map<string, Lane> {
  const cached = treeCache.get(sessions);
  if (cached) return cached;
  const index = new Map<string, Lane>();
  const visit = (node: Lane) => {
    index.set(node.key, node);
    node.children.forEach(visit);
  };
  buildSessionControlPlaneView([...sessions.values()], 'hierarchy').groups.forEach((group) =>
    group.nodes.forEach(visit),
  );
  treeCache.set(sessions, index);
  return index;
}

/** Direct child lanes the tree places under a pinned session, including promoted grandchildren. */
export function pinnedChildLanes(
  sessions: ReadonlyMap<string, NativeSessionInfo>,
  executionNodeId: string,
  sessionId: string,
): readonly Lane[] {
  return (
    indexTree(sessions).get(sessionControlPlaneKey(executionNodeId, sessionId))?.children ?? []
  );
}

function isPinnedLaneListExpanded(key: string): boolean {
  return expandedPins.has(key);
}

function togglePinnedLaneList(key: string): void {
  if (!expandedPins.delete(key)) expandedPins.add(key);
}

function laneHref(session: NativeSessionInfo): string {
  return `#native?sessionId=${encodeURIComponent(session.id)}&executionNodeId=${encodeURIComponent(session.executionNodeId)}`;
}

export function renderPinnedChildLanes(key: string, lanes: readonly Lane[], onToggle: () => void) {
  if (lanes.length === 0) return nothing;
  const expanded = isPinnedLaneListExpanded(key);
  const attention = lanes.reduce((sum, lane) => sum + lane.rollup.attention, 0);
  return html`<button
      type="button"
      class="fa-pinned-lanes-toggle"
      style=${`position:absolute;top:5px;right:28px;padding:0 6px;border:1px solid ${colors.bgCardHover};border-radius:999px;background:${colors.bgSurface};font-size:10px;cursor:pointer;color:${attention ? colors.statusWarn : colors.textSecondary}`}
      data-testid="pinned-child-lanes-toggle"
      aria-expanded=${expanded ? 'true' : 'false'}
      title=${`${lanes.length} child ${lanes.length === 1 ? 'lane' : 'lanes'}${attention ? `, ${attention} need input` : ''}`}
      @click=${(event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        togglePinnedLaneList(key);
        onToggle();
      }}
    >
      ${expanded ? '▾' : '▸'} ${lanes.length}${attention ? html` · ${attention}!` : nothing}
    </button>
    ${expanded
      ? html`<div
          class="fa-pinned-lanes"
          data-testid="pinned-child-lanes"
          style="display:grid;gap:2px;padding:2px 0 2px 14px;font-size:11px"
        >
          ${lanes.map(
            (lane) =>
              html`<a
                class="fa-pinned-lane"
                style=${`display:flex;justify-content:space-between;text-decoration:none;color:${lane.rollup.attention ? colors.statusWarn : colors.textSecondary}`}
                href=${laneHref(lane.session)}
                data-pinned-lane=${lane.key}
                >${lane.session.hierarchy?.laneLabel ||
                lane.session.name ||
                lane.session.id.slice(0, 8)} <span>${lane.session.state}</span></a
              >`,
          )}
        </div>`
      : nothing}`;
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

type PinnedLane = ReturnType<typeof pinnedChildLanes>[number];
const NO_LANES = { lanes: [], onToggle: () => undefined };

/** Co-Pilot lanes hang off whichever native session the runtime currently drives. */
function copilotLanes(host: AppShellHost) {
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
  children: { lanes: readonly PinnedLane[]; onToggle: () => void } = NO_LANES,
) {
  const ariaCurrent = pinnedAriaCurrent(view.selected, view.href, route);
  return guard(
    [
      pin ?? key,
      children.lanes,
      isPinnedLaneListExpanded(key),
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
        ${renderPinnedChildLanes(key, children.lanes, children.onToggle)}
        ${pin
          ? html`<button
              class="fa-active-run-unpin"
              title=${`Unpin ${view.displayLabel}`}
              aria-label=${`Unpin ${view.displayLabel}`}
              @click=${(event: Event) => {
                event.preventDefault();
                event.stopPropagation();
                if (pin === COPILOT_PIN_KEY) setCopilotSidebarPinned(false);
                else unpinWorkspace(pin);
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
            unpinWorkspace(pin);
          }}
        >
          ×
        </button>
      </div>
    `,
  );
}

let reorderModule: typeof import('./pinned-slots-reorder.js') | undefined;
let reorderLoad: Promise<void> | undefined;

/**
 * Reorder stays off the cold-start chunk: the list loads it on its first render with two or more
 * cards and enables dragging once it is ready. A failed load is retried on a later render.
 */
function loadPinnedReorder(host: Pick<AppShellHost, 'requestUpdate'>): void {
  reorderLoad ??= import('./pinned-slots-reorder.js')
    .then((module) => {
      reorderModule = module;
      host.requestUpdate();
    })
    .finally(() => {
      if (!reorderModule) reorderLoad = undefined;
    });
}

export function renderPinnedSlotsNav(host: AppShellHost) {
  if (!host._sidebarExpanded) return nothing;
  const nav = resolvePinnedWorkspacesNav(host, host.pinnedCopilotQuery.state.status === 'loading');
  const keys = nav.items.map((item) => item.key);
  const reorderable = keys.length > 1 && Boolean(reorderModule);
  if (keys.length > 1 && !reorderModule) loadPinnedReorder(host);
  const reorder = (event: Event) => reorderModule?.handlePinnedReorderEvent(event, keys);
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
      ${renderWorkerReadStatus(host)}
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
