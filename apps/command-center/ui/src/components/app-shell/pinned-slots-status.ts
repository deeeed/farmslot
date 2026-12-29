import { html, nothing } from 'lit';

import { gateway } from '../../gateway-client.js';
import { pinnedWorkerReadError } from '../app-shell-nav-model.js';

import type { AppShellHost } from './types.js';

function readsPinnedWorkers(host: AppShellHost): boolean {
  return (
    host.pinnedSlots.some((pin) => !('nativeSessionId' in pin)) &&
    host.workerQuery.belongsToWorkspace
  );
}

/** Marks saved worker data inside the section head, so the cards below never move. */
export function renderWorkerFreshness(host: AppShellHost) {
  const notice = host.workerReadDelay.visible;
  if (!notice || !readsPinnedWorkers(host)) return nothing;
  return html`<span
    role="img"
    data-pinned-workers-freshness="stale"
    title=${notice.text}
    aria-label=${notice.text}
    >stale</span
  >`;
}

/** Unsupported or failed worker reads for pinned slots and runs; renders only on trouble. */
export function renderWorkerReadStatus(host: AppShellHost) {
  if (!readsPinnedWorkers(host)) return nothing;
  const state = host.workerObservation;
  const error = pinnedWorkerReadError(state);
  return html`
    ${state.status === 'unsupported'
      ? html`<p class="fa-active-runs-note">Worker updates are unavailable on this gateway.</p>`
      : nothing}
    ${error
      ? html`<p class="fa-active-runs-note" role="alert" data-pinned-workers-error>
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
