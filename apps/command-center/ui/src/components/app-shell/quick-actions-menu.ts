import { html, nothing } from 'lit';

import { copilotDisplayName } from '@farmslot/protocol';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { shortcutHint } from '../../utils/keyboard-shortcuts-live.js';

import { type QuickActionItem, quickActionItems } from './quick-actions-model.js';
import {
  copilotOverlayAvailable,
  currentHiddenControls,
  runQuickAction,
  setQuickActionsOpen,
} from './quick-actions-renderers.js';
import type { AppShellHost } from './types.js';

const quickActionsStyles = html`<style>
  farm-app .fa-qa-scrim {
    position: fixed;
    inset: 0;
    z-index: 41;
  }
  farm-app .fa-qa-menu {
    position: fixed;
    right: 20px;
    bottom: 70px;
    z-index: 43;
    min-width: 230px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 6px;
    border-radius: 10px;
    border: 1px solid ${colors.bgCardHover};
    background: ${colors.bgSurface};
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.55);
    font-family: ${fonts.mono};
    font-size: ${fonts.sizeSm};
  }
  farm-app .fa-qa-item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 7px 10px;
    border: none;
    border-radius: 6px;
    background: transparent;
    color: ${colors.textPrimary};
    font: inherit;
    text-align: left;
    text-decoration: none;
    cursor: pointer;
  }
  farm-app .fa-qa-item:hover,
  farm-app .fa-qa-item:focus-visible {
    background: ${colors.bgCard};
  }
  farm-app .fa-qa-item--primary-action {
    color: ${colors.accent};
    font-weight: 700;
  }
  farm-app .fa-qa-item--overflow {
    color: ${colors.textSecondary};
    font-size: ${fonts.sizeXs};
    padding: 5px 10px;
  }
  farm-app .fa-qa-icon {
    width: 16px;
    text-align: center;
  }
  farm-app .fa-qa-label {
    flex: 1;
  }
  farm-app .fa-qa-divider {
    height: 1px;
    margin: 4px 6px;
    background: ${colors.bgCardHover};
  }
</style>`;

function renderQuickActionItem(host: AppShellHost, item: QuickActionItem) {
  const classes = `fa-qa-item ${item.id === 'copilot' ? 'fa-qa-item--primary-action' : ''} ${
    item.tier === 'overflow' ? 'fa-qa-item--overflow' : ''
  }`;
  const body = html`<span class="fa-qa-icon" aria-hidden="true">${item.icon}</span>
    <span class="fa-qa-label">${item.label}</span>
    ${item.badge
      ? html`<span class="fa-badge-count" data-testid="quick-action-badge">${item.badge}</span>`
      : nothing}
    ${item.kbd ? html`<kbd class="fa-copilot-fab-kbd">${item.kbd}</kbd>` : nothing}`;
  if (!item.href) {
    return html`<button
      type="button"
      role="menuitem"
      class=${classes}
      data-testid=${`quick-action-${item.id}`}
      @click=${() => runQuickAction(host, item)}
    >
      ${body}
    </button>`;
  }
  return html`<a
    role="menuitem"
    class=${classes}
    href=${item.href}
    data-testid=${`quick-action-${item.id}`}
    @click=${() => {
      host.quickActionsOpen = false;
    }}
    >${body}</a
  >`;
}

/** ARIA menu keys: Up/Down (wrapping), Home and End move focus between items. */
function onQuickActionsMenuKeyDown(event: KeyboardEvent): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const menu = event.currentTarget;
  if (!(menu instanceof HTMLElement)) return;
  const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  if (items.length === 0) return;
  event.preventDefault();
  const current = items.findIndex((item) => item === document.activeElement);
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? items.length - 1
        : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
  items[next]?.focus();
}

export function renderQuickActionsMenu(host: AppShellHost) {
  const items = quickActionItems({
    featureFlags: host.featureFlags,
    needsYouCount: host.needsYouCount,
    copilotOverlayAvailable: copilotOverlayAvailable(host),
    copilotLabel: copilotDisplayName(host.pinnedCopilotSession),
    hiddenControls: currentHiddenControls(host),
    copilotShortcut: shortcutHint('global.copilot'),
  });
  const primary = items.filter((item) => item.tier === 'primary');
  const hidden = items.filter((item) => item.tier === 'hidden-control');
  const overflow = items.filter((item) => item.tier === 'overflow');
  return html`${quickActionsStyles}
    <div class="fa-qa-scrim" @click=${() => setQuickActionsOpen(host, false)}></div>
    <div
      class="fa-qa-menu"
      role="menu"
      aria-label="Quick Actions"
      data-testid="quick-actions-menu"
      @keydown=${onQuickActionsMenuKeyDown}
    >
      ${primary.map((item) => renderQuickActionItem(host, item))}
      ${hidden.length > 0
        ? html`<div class="fa-qa-divider" role="separator"></div>
            ${hidden.map((item) => renderQuickActionItem(host, item))}`
        : nothing}
      ${overflow.length > 0 ? html`<div class="fa-qa-divider" role="separator"></div>` : nothing}
      ${overflow.map((item) => renderQuickActionItem(host, item))}
    </div>`;
}
