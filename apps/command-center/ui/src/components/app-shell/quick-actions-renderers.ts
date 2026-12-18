import { html, nothing } from 'lit';

import { copilotDisplayName } from '@farmslot/protocol';

import { colors, fonts } from '../../styles/theme-tokens.js';
import { shouldShowCopilotOverlayTrigger } from '../chat/copilot-overlay-trigger.js';

import { setCopilotOverlayOpen } from './copilot-controller.js';
import { type QuickActionItem, quickActionItems } from './quick-actions-model.js';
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

export function setQuickActionsOpen(host: AppShellHost, open: boolean): void {
  host.quickActionsOpen = open;
  if (!open) {
    void host.updateComplete.then(() =>
      host.querySelector<HTMLElement>('[data-testid="cc-copilot-overlay-trigger"]')?.focus(),
    );
  }
}

function copilotOverlayAvailable(host: AppShellHost): boolean {
  return shouldShowCopilotOverlayTrigger({
    workspaceAccess: host.shownWorkspaceAccess,
    route: host.route,
    devCaptureMode: host.devCaptureMode,
    copilotOverlayEnabled: host.featureFlags.copilotOverlay,
  });
}

/** The `✦` launcher shows on every farm route except Setup and dev capture. */
export function shouldShowQuickActions(host: AppShellHost): boolean {
  return (
    host.shownWorkspaceAccess === 'farm' && !host.devCaptureMode && host.route !== 'onboarding'
  );
}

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
      @click=${() => {
        host.quickActionsOpen = false;
        setCopilotOverlayOpen(host, true);
      }}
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

function renderQuickActionsMenu(host: AppShellHost) {
  const items = quickActionItems({
    featureFlags: host.featureFlags,
    decisionCount: host.decisionCount,
    copilotOverlayAvailable: copilotOverlayAvailable(host),
    copilotLabel: copilotDisplayName(host.pinnedCopilotSession),
  });
  const primary = items.filter((item) => item.tier === 'primary');
  const overflow = items.filter((item) => item.tier === 'overflow');
  return html`<div class="fa-qa-scrim" @click=${() => setQuickActionsOpen(host, false)}></div>
    <div class="fa-qa-menu" role="menu" aria-label="Quick Actions" data-testid="quick-actions-menu">
      ${primary.map((item) => renderQuickActionItem(host, item))}
      ${overflow.length > 0 ? html`<div class="fa-qa-divider" role="separator"></div>` : nothing}
      ${overflow.map((item) => renderQuickActionItem(host, item))}
    </div>`;
}

export function renderQuickActionsLauncher(host: AppShellHost) {
  const pending = host.decisionCount;
  return html`${quickActionsStyles}
    ${host.quickActionsOpen ? renderQuickActionsMenu(host) : nothing}
    <button
      type="button"
      class="fa-copilot-fab"
      data-testid="cc-copilot-overlay-trigger"
      aria-haspopup="menu"
      aria-expanded=${host.quickActionsOpen ? 'true' : 'false'}
      aria-label=${`Quick Actions (${copilotDisplayName(host.pinnedCopilotSession)}: Cmd+J)`}
      title=${`Quick Actions · ${copilotDisplayName(host.pinnedCopilotSession)} (⌘J)`}
      @click=${() => setQuickActionsOpen(host, !host.quickActionsOpen)}
    >
      <span class="fa-copilot-fab-glyph" aria-hidden="true">✦</span>
      ${pending > 0
        ? html`<span class="fa-badge-count" data-testid="quick-actions-pending">${pending}</span>`
        : nothing}
    </button>`;
}
