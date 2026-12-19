import { html, nothing } from 'lit';

import { gateway } from '../../gateway-client.js';
import { pinnedWorkerReadError } from '../app-shell-nav-model.js';

import type { AppShellHost } from './types.js';

/** Stale, unsupported, or failed worker reads for pinned slots and runs; renders only on trouble. */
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
