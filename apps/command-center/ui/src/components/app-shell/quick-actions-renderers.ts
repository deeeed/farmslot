import { html, nothing } from 'lit';

import { copilotDisplayName } from '@farmslot/protocol';

import { colors, fonts } from '../../styles/theme-tokens.js';
import {
  type HiddenToolbarAction,
  hiddenToolbarActions,
  requestToolbarReveal,
} from '../../utils/toolbar-actions.js';
import { readCurrentUiDensity } from '../../utils/ui-density.js';
import { shouldShowCopilotOverlayTrigger } from '../chat/copilot-overlay-trigger.js';
import type { CommandPaletteItem } from '../shared/command-palette-model.js';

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
  if (open) {
    void host.updateComplete.then(() =>
      host
        .querySelector<HTMLElement>('[data-testid="quick-actions-menu"] [role="menuitem"]')
        ?.focus(),
    );
  } else {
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

function currentHiddenControls(host: AppShellHost): HiddenToolbarAction[] {
  return hiddenToolbarActions(readCurrentUiDensity().controls, {
    chatOpen: host.route === 'native' || host.route === 'copilot',
    copilotDrawerAvailable: copilotOverlayAvailable(host),
  });
}

/** ⌘K entries for the same hidden controls, so neither launcher locks an operator out. */
export function hiddenToolbarPaletteItems(host: AppShellHost): CommandPaletteItem[] {
  return currentHiddenControls(host).map((hidden) => ({
    id: `reveal-${hidden.control}`,
    category: 'Quick Actions',
    title: hidden.label,
    subtitle: 'Hidden by Interface & Toolbar; shows it here without changing your preset',
    icon: '+',
    keywords: ['show', 'reveal', 'toolbar', 'hidden', hidden.control, hidden.label.toLowerCase()],
    href: '#config/interface',
    actionId: 'reveal-toolbar-control',
  }));
}

/** Runs the hidden-control action a ⌘K entry names (its id is `reveal-<control>`). */
export function runHiddenToolbarPaletteItem(host: AppShellHost, id: string): void {
  const hidden = currentHiddenControls(host).find((item) => `reveal-${item.control}` === id);
  if (hidden) runQuickAction(host, { reveal: hidden.control });
}

/** Co-Pilot opens the drawer; a hidden control is revealed in place (the preset is unchanged). */
export function runQuickAction(host: AppShellHost, item: Pick<QuickActionItem, 'reveal'>): void {
  host.quickActionsOpen = false;
  if (!item.reveal) {
    setCopilotOverlayOpen(host, true);
    return;
  }
  if (item.reveal === 'quickSidekick') {
    setCopilotOverlayOpen(host, true);
    void import('./copilot-sidekicks.js').then((mod) => mod.spawnQuickSidekick(host));
    return;
  }
  requestToolbarReveal(item.reveal);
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

function renderQuickActionsMenu(host: AppShellHost) {
  const items = quickActionItems({
    featureFlags: host.featureFlags,
    decisionCount: host.decisionCount,
    copilotOverlayAvailable: copilotOverlayAvailable(host),
    copilotLabel: copilotDisplayName(host.pinnedCopilotSession),
    hiddenControls: currentHiddenControls(host),
  });
  const primary = items.filter((item) => item.tier === 'primary');
  const hidden = items.filter((item) => item.tier === 'hidden-control');
  const overflow = items.filter((item) => item.tier === 'overflow');
  return html`<div class="fa-qa-scrim" @click=${() => setQuickActionsOpen(host, false)}></div>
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
