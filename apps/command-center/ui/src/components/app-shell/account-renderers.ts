import { html, nothing } from 'lit';

import { dismissDeletedDraftNotice, getDeletedDraftCount } from '../../resource-cache.js';

import { accountOverlayInset } from './account-overlay-position.js';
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
  .fa-account-error {
    position: fixed;
    bottom: 16px;
    z-index: 100;
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 6px;
    border: 1px solid var(--color-status-fail, #f87171);
    border-radius: 6px;
    background: var(--color-bg-surface, #181820);
  }
  .fa-account-error button {
    padding: 2px 8px;
    border: 1px solid var(--color-border, #494955);
    border-radius: 4px;
    background: transparent;
    color: var(--color-text-primary, #e8e8ee);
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

/** Retry and Reload side by side, with the overlay's padding and border. */
const ERROR_OVERLAY_WIDTH = 140;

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
  // Fixed like the loaded menu, so a failure never resizes the sidebar or the native header.
  // Reload covers a redeploy that removed the old hashed chunk, which Retry would refetch in vain.
  return html`<div
    class="fa-account-error"
    role="alert"
    style=${accountOverlayInset(host, ERROR_OVERLAY_WIDTH)}
    data-lazy-view-error="account-menu"
    title=${`Account menu failed to load: ${state.error}`}
  >
    <button
      type="button"
      data-lazy-view-retry="account-menu"
      @click=${() => loadAccountMenu(host, true)}
    >
      Retry
    </button>
    <button type="button" data-lazy-view-reload="account-menu" @click=${() => location.reload()}>
      Reload
    </button>
  </div>`;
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
