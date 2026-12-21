import { html, nothing } from 'lit';

import { copilotDisplayName } from '@farmslot/protocol';

import { shortcutHint } from '../../utils/keyboard-shortcuts-live.js';
import {
  type HiddenToolbarAction,
  hiddenToolbarActions,
  requestToolbarReveal,
} from '../../utils/toolbar-actions.js';
import { readCurrentUiDensity } from '../../utils/ui-density.js';
import { shouldShowCopilotOverlayTrigger } from '../chat/copilot-overlay-trigger.js';
import type { CommandPaletteItem } from '../shared/command-palette-model.js';
import { renderLazyOverlay } from '../shared/lazy-view-renderer.js';

import { setCopilotOverlayOpen } from './copilot-controller.js';
import { getLoadedQuickActionsMenuModule } from './lazy-modal-bridges.js';
import { shellLazyPanels } from './lazy-panels.js';
import type { QuickActionItem } from './quick-actions-model.js';
import type { AppShellHost } from './types.js';

/** The menu loads on first use, so focus waits for it, and finds nothing if it was closed since. */
async function focusQuickActionsMenu(host: AppShellHost): Promise<void> {
  if (!(await shellLazyPanels.load('quick-actions-menu'))) return;
  await host.updateComplete;
  host.querySelector<HTMLElement>('[data-testid="quick-actions-menu"] [role="menuitem"]')?.focus();
}

export function setQuickActionsOpen(host: AppShellHost, open: boolean): void {
  host.quickActionsOpen = open;
  if (open) {
    void focusQuickActionsMenu(host);
  } else {
    void host.updateComplete.then(() =>
      host.querySelector<HTMLElement>('[data-testid="cc-copilot-overlay-trigger"]')?.focus(),
    );
  }
}

export function copilotOverlayAvailable(host: AppShellHost): boolean {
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

export function currentHiddenControls(host: AppShellHost): HiddenToolbarAction[] {
  return hiddenToolbarActions(readCurrentUiDensity().controls, {
    chatOpen: host.route === 'native',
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

export function renderQuickActionsLauncher(host: AppShellHost) {
  const pending = host.needsYouCount;
  return html`${host.quickActionsOpen
      ? renderLazyOverlay(
          shellLazyPanels,
          'quick-actions-menu',
          () => getLoadedQuickActionsMenuModule()?.renderQuickActionsMenu(host) ?? html``,
          {
            onClose: () => setQuickActionsOpen(host, false),
            onRetrySuccess: () => void focusQuickActionsMenu(host),
          },
        )
      : nothing}
    <button
      type="button"
      class="fa-copilot-fab"
      data-testid="cc-copilot-overlay-trigger"
      aria-haspopup="menu"
      aria-expanded=${host.quickActionsOpen ? 'true' : 'false'}
      aria-label=${`Quick Actions (${copilotDisplayName(host.pinnedCopilotSession)}: ${shortcutHint('global.copilot')})`}
      title=${`Quick Actions · ${copilotDisplayName(host.pinnedCopilotSession)} (${shortcutHint('global.copilot')})`}
      @click=${() => setQuickActionsOpen(host, !host.quickActionsOpen)}
    >
      <span class="fa-copilot-fab-glyph" aria-hidden="true">✦</span>
      ${pending > 0
        ? html`<span class="fa-badge-count" data-testid="quick-actions-pending">${pending}</span>`
        : nothing}
    </button>`;
}
