import { isDesktopClient } from '../../desktop-connection.js';
import { gateway } from '../../gateway-client.js';
import { getResourceIsGlobalAdmin } from '../../resource-cache.js';
import {
  currentLocationSnapshot,
  resolveDefaultRouteForEmptyHash,
  resolveShellHashState,
} from '../../utils/app-shell-routing.js';
import { navigateHash, prepareNavigationLink } from '../../utils/url-state.js';
import type { ShellRoute } from '../app-shell-nav-model.js';
import {
  isCopilotOverlayShortcutKey,
  shouldShowCopilotOverlayTrigger,
} from '../chat/copilot-overlay-trigger.js';
import type { CommandPaletteItem } from '../shared/command-palette-model.js';
import { isCommandPaletteShortcutKey } from '../shared/command-palette-shortcut.js';

import { openFullCopilot, setCopilotOverlayOpen } from './copilot-controller.js';
import { preloadShellRoutePanel } from './lazy-panels.js';
import { dismissWhatsNew } from './modals-controller.js';
import type { AppShellHost } from './types.js';

export function navigateShellRoute(route: ShellRoute): void {
  navigateHash(`#${route}`);
}

export async function loadShellDevHarness(host: AppShellHost): Promise<void> {
  if (host.devHarnessLoaded) return;
  await import('../../dev/dev-harness.js');
  host.devHarnessLoaded = true;
}

export function applyShellHash(host: AppShellHost): void {
  const isGlobalAdmin =
    gateway.isGlobalAdmin ||
    (gateway.connectionState !== 'connected' && getResourceIsGlobalAdmin());
  const defaultRoute = resolveDefaultRouteForEmptyHash({
    featureFlags: host.featureFlags,
    isGlobalAdmin,
    isDesktop: isDesktopClient(),
  });
  const result = resolveShellHashState({
    currentHash: currentLocationSnapshot().hash,
    access: host.shownWorkspaceAccess,
    connection: host.connection,
    featureFlags: host.featureFlags,
    defaultRoute,
  });

  host.decisionGateParam = result.decisionGateParam;
  host.nativeSessionParam = result.nativeSessionParam;
  host.nativeNodeParam = result.nativeNodeParam;

  if (result.closeCommandPalette && host.commandPaletteOpen) host.commandPaletteOpen = false;
  if (result.closeCopilotOverlay && host.copilotOverlayOpen) host.copilotOverlayOpen = false;
  if (result.terminalRunParam !== undefined) host.terminalRunParam = result.terminalRunParam;
  if (result.terminalLaunchParam !== undefined) {
    host.terminalLaunchParam = result.terminalLaunchParam;
  }
  if (result.devCaptureMode !== undefined) host.devCaptureMode = result.devCaptureMode;
  if (result.route !== undefined) host.route = result.route;
  if (result.slotParam !== undefined) host.slotParam = result.slotParam;
  if (result.runParam !== undefined) host.runParam = result.runParam;
  if (result.familyParam !== undefined) host.familyParam = result.familyParam;
  if (result.familyRunParam !== undefined) host.familyRunParam = result.familyRunParam;
  if (result.configParam !== undefined) host.configParam = result.configParam;
  if (result.compareIdA !== undefined) host.compareIdA = result.compareIdA;
  if (result.compareIdB !== undefined) host.compareIdB = result.compareIdB;
  if (result.replaceHash) navigateHash(result.replaceHash, 'replace');
  if (result.shouldLoadDevHarness) void loadShellDevHarness(host);
  preloadShellRoutePanel(host);
}

export function handleWorkspaceAnchorNavigation(host: AppShellHost, event: MouseEvent): void {
  const link = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
  if (!(link instanceof HTMLAnchorElement) || link.hasAttribute('download')) return;
  const state = prepareNavigationLink(link.getAttribute('href'), host.navigationLinks.get(link));
  if (!state) {
    host.navigationLinks.delete(link);
    return;
  }
  host.navigationLinks.set(link, state);
  link.setAttribute('href', state.appliedHref);
}

export function handleGlobalShellKeyDown(host: AppShellHost, e: KeyboardEvent): void {
  if (gateway.workspaceAccess !== 'farm') return;
  if (e.key === 'Escape' && host.commandPaletteOpen) {
    e.preventDefault();
    host.commandPaletteOpen = false;
    return;
  }
  if (e.key === 'Escape' && host.versionDetailsOpen) {
    host.versionDetailsOpen = false;
    return;
  }
  if (e.key === 'Escape' && host.pairingOpen) {
    host.pairingOpen = false;
    return;
  }
  if (e.key === 'Escape' && host.whatsNewOpen) {
    dismissWhatsNew(host);
    return;
  }
  if (e.key === 'Escape' && host.copilotOverlayOpen) {
    if (
      e.defaultPrevented ||
      host.querySelector(
        '.fa-copilot-overlay-drawer copilot-soul-modal[open], .fa-copilot-overlay-drawer .ss-modal-backdrop',
      )
    ) {
      return;
    }
    e.preventDefault();
    setCopilotOverlayOpen(host, false);
    return;
  }
  if (isCommandPaletteShortcutKey(e)) {
    e.preventDefault();
    host.commandPaletteOpen = !host.commandPaletteOpen;
    return;
  }
  if (
    isCopilotOverlayShortcutKey(e) &&
    shouldShowCopilotOverlayTrigger({
      workspaceAccess: host.shownWorkspaceAccess,
      route: host.route,
      devCaptureMode: host.devCaptureMode,
      copilotOverlayEnabled: host.featureFlags.copilotOverlay,
    })
  ) {
    e.preventDefault();
    setCopilotOverlayOpen(host, !host.copilotOverlayOpen);
  }
}

export function handleCommandPaletteSelect(host: AppShellHost, item: CommandPaletteItem): void {
  host.commandPaletteOpen = false;
  if (item.actionId === 'open-copilot') {
    if (!host.featureFlags.copilot) return;
    openFullCopilot(host);
    return;
  }
  if (item.actionId === 'toggle-copilot-overlay') {
    if (
      !shouldShowCopilotOverlayTrigger({
        workspaceAccess: host.shownWorkspaceAccess,
        route: host.route,
        devCaptureMode: host.devCaptureMode,
        copilotOverlayEnabled: host.featureFlags.copilotOverlay,
      })
    ) {
      return;
    }
    setCopilotOverlayOpen(host, !host.copilotOverlayOpen);
    return;
  }
  navigateHash(item.href);
  applyShellHash(host);
}
