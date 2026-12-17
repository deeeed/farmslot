import { html, nothing } from 'lit';
import { guard } from 'lit/directives/guard.js';
import { repeat } from 'lit/directives/repeat.js';

import { gateway } from '../../gateway-client.js';
import {
  type PinnedNativeSessionPreference,
  type PinnedWorkspacePreference,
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

type PinnedNativeSessionHost = Pick<
  AppShellHost,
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
  return renderPinnedSessionCard(view, host.route, pin, pin.nativeSessionId);
}

/** Shared card for pinned chats and the #1 Co-Pilot shortcut; only saved pins can be unpinned. */
export function renderPinnedSessionCard(
  view: PinnedNativeSessionDisplay,
  route: string,
  pin: PinnedNativeSessionPreference | null,
  key: string,
) {
  const ariaCurrent = pinnedAriaCurrent(view.selected, view.href, route);
  return guard(
    [
      pin ?? key,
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
        ${pin
          ? html`<button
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

export function renderPinnedSlotsNav(host: AppShellHost) {
  if (!host._sidebarExpanded) return nothing;
  const nav = resolvePinnedWorkspacesNav(host, host.pinnedCopilotQuery.state.status === 'loading');
  return html`
    <div class="fa-active-runs" aria-label="Pinned workspaces">
      <div class="fa-active-runs-head">
        <span>Pinned workspaces</span>
        <span>${nav.countLabel}</span>
      </div>
      ${nav.copilot ? renderPinnedSessionCard(nav.copilot, host.route, null, 'copilot') : nothing}
      ${renderWorkerReadStatus(host)}
      ${nav.emptyLabel
        ? html`<div class="fa-active-runs-empty">${nav.emptyLabel}</div>`
        : html`${repeat(
            nav.pins,
            (pin) =>
              'runId' in pin
                ? `run:${pin.runId}`
                : 'nativeSessionId' in pin
                  ? `native:${pin.executionNodeId}:${pin.nativeSessionId}`
                  : `slot:${pin.slotId}`,
            (pin) => renderPinnedSlotShortcut(host, pin),
          )}`}
    </div>
  `;
}
