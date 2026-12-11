import { html, nothing } from 'lit';

import { dismissDeletedDraftNotice, getDeletedDraftCount } from '../../resource-cache.js';

import { getLoadedAccountMenuModule } from './lazy-modal-bridges.js';
import { shellLazyPanels } from './lazy-panels.js';
import type { AppShellHost } from './types.js';

/** Drafts rule 6: a principal change deleted the previous account's unsaved drafts. */
export function renderDraftNotice() {
  const deleted = getDeletedDraftCount();
  return deleted
    ? html`<div
        class="fa-draft-notice"
        role="status"
        data-testid="drafts-deleted-notice"
        data-count=${deleted}
      >
        ${deleted} unsaved ${deleted === 1 ? 'edit' : 'edits'} from the previous account
        ${deleted === 1 ? 'was' : 'were'} deleted.
        <button @click=${() => dismissDeletedDraftNotice()}>Dismiss</button>
      </div>`
    : nothing;
}

const accountControlStyles = html`<style>
  .fa-account-menu summary {
    list-style: none;
    cursor: pointer;
    color: var(--color-text-muted, #92929f);
    font-size: 18px;
    padding: 8px;
  }
  .fa-account-menu summary::-webkit-details-marker {
    display: none;
  }
  .fa-account-retry {
    display: block;
    width: 32px;
    margin: 0 auto;
    padding: 2px 0;
    border: 1px solid currentColor;
    border-radius: 4px;
    background: transparent;
    color: var(--color-status-fail, #f87171);
    font-size: 14px;
    cursor: pointer;
  }
  .fa-draft-notice {
    position: fixed;
    right: 12px;
    bottom: 8px;
    z-index: 200;
    padding: 6px 10px;
    border: 1px solid #70551e;
    border-radius: 4px;
    background: #241d10;
    color: #f2cf83;
    font-size: 12px;
  }
</style>`;

function loadAccountMenu(host: AppShellHost, retry = false): void {
  const pending = retry
    ? shellLazyPanels.retry('account-menu')
    : shellLazyPanels.load('account-menu');
  void pending.finally(() => host.requestUpdate());
}

function onAccountMenuToggle(host: AppShellHost, event: Event): void {
  const details = event.currentTarget;
  if (details && 'open' in details && details.open === true) {
    loadAccountMenu(host);
  }
}

/** The menu chunk is fetched only once the disclosure opens; closed renders never import it. */
function renderAccountMenuBody(host: AppShellHost) {
  const state = shellLazyPanels.getState('account-menu');
  if (state.status === 'loaded') {
    return getLoadedAccountMenuModule()?.renderAccountMenu(host) ?? nothing;
  }
  if (state.status !== 'error') return nothing;
  // Fits the 48 px collapsed sidebar; the full reason stays in the tooltip.
  return html`<button
    type="button"
    class="fa-account-retry"
    role="alert"
    data-lazy-view-error="account-menu"
    data-lazy-view-retry="account-menu"
    aria-label="Account menu failed to load. Retry"
    title=${`Account menu failed to load: ${state.error}. Click to retry.`}
    @click=${() => loadAccountMenu(host, true)}
  >
    ↻
  </button>`;
}

export function renderAccountControl(host: AppShellHost) {
  return html`
    ${accountControlStyles}
    <details class="fa-account-menu" @toggle=${(event: Event) => onAccountMenuToggle(host, event)}>
      <summary class="fa-nav-btn" aria-label="Account" title="Account" data-testid="account-menu">
        ⋯
      </summary>
      ${renderAccountMenuBody(host)}
    </details>
  `;
}
