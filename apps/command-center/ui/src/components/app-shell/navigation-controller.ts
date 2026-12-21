import { isDesktopClient } from '../../desktop-connection.js';
import { gateway } from '../../gateway-client.js';
import { getResourceIsGlobalAdmin, getResourceWorkspaceKey } from '../../resource-cache.js';
import {
  currentLocationSnapshot,
  resolveDefaultRouteForEmptyHash,
  resolveShellHashState,
} from '../../utils/app-shell-routing.js';
import { APPLE_PLATFORM } from '../../utils/keyboard-chord.js';
import { shortcutFocus } from '../../utils/keyboard-focus.js';
import { liveShortcutBindings } from '../../utils/keyboard-shortcuts-live.js';
import { sectionRouteMemory } from '../../utils/section-route-memory.js';
import { navigateHash } from '../../utils/url-state.js';
import type { ShellRoute } from '../app-shell-nav-model.js';
import { shouldShowCopilotOverlayTrigger } from '../chat/copilot-overlay-trigger.js';
import type { CommandPaletteItem } from '../shared/command-palette-model.js';
import {
  isCommandPaletteShortcutKey,
  isCopilotOverlayShortcutKey,
} from '../shared/command-palette-shortcut.js';

import { applyWorkspaceAnchorNavigation, isPrimaryUnmodifiedClick } from './anchor-navigation.js';
import { openFullCopilot, setCopilotOverlayOpen } from './copilot-controller.js';
import {
  createShortcutHandler,
  runKeyboardPaletteAction,
} from './keyboard-shortcuts-controller.js';
import { preloadShellRoutePanel } from './lazy-panels.js';
import { dismissWhatsNew } from './modals-controller.js';
import { runHiddenToolbarPaletteItem, setQuickActionsOpen } from './quick-actions-renderers.js';
import type { AppShellHost } from './types.js';

function sectionMemoryScope(): string {
  return (
    getResourceWorkspaceKey() || (typeof location !== 'undefined' ? location.origin : 'default')
  );
}

function navigateShellPath(path: string): void {
  sectionRouteMemory.record(currentLocationSnapshot().hash, sectionMemoryScope());
  navigateHash(`#${path}`);
}

export function navigateShellRoute(route: ShellRoute): void {
  navigateShellPath(route);
}

/** Shortcuts first, then the keys that open and close the shell's own panels. */
export function createShellKeyHandler(host: AppShellHost): (event: KeyboardEvent) => void {
  const handleShortcut = createShortcutHandler(host, navigateShellPath);
  return (event) => {
    if (!handleShortcut(event)) handleGlobalShellKeyDown(host, event);
  };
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
  if (host.shownWorkspaceAccess === 'farm') {
    sectionRouteMemory.record(currentLocationSnapshot().hash, sectionMemoryScope());
  }
  if (result.shouldLoadDevHarness) void loadShellDevHarness(host);
  preloadShellRoutePanel(host);
}

/**
 * A phone's expanded sidebar covers the page. Using or focusing anything outside it, or following
 * one of its links, closes it.
 */
export function dismissPhoneSidebar(host: AppShellHost, event: Event): void {
  if (!host._sidebarExpanded || !window.matchMedia('(max-width: 720px)').matches) return;
  const path = event.composedPath().filter((node) => node instanceof Element);
  const inside = path.some((node) => node.matches('farm-app > nav'));
  const followsLink =
    event instanceof MouseEvent &&
    isPrimaryUnmodifiedClick(event) &&
    path.some((node) => node instanceof HTMLAnchorElement);
  if (!inside || followsLink) host.toggleSidebar();
}

export function handleWorkspaceAnchorNavigation(host: AppShellHost, event: MouseEvent): void {
  const link = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
  if (!(link instanceof HTMLAnchorElement)) return;
  const snapshot = currentLocationSnapshot();
  applyWorkspaceAnchorNavigation({
    link,
    event,
    navigationLinks: host.navigationLinks,
    currentHash: snapshot.hash,
    currentHref: snapshot.href,
    workspaceAccess: host.shownWorkspaceAccess,
    scope: sectionMemoryScope(),
  });
}

export function handleGlobalShellKeyDown(host: AppShellHost, e: KeyboardEvent): void {
  if (gateway.workspaceAccess !== 'farm') return;
  if (e.key === 'Escape' && host.commandPaletteOpen) {
    e.preventDefault();
    host.commandPaletteOpen = false;
    return;
  }
  if (e.key === 'Escape' && host.shortcutsOpen) {
    // The open dialog takes its own Escape; this one came while it was still loading.
    host.shortcutsOpen = false;
    return;
  }
  if (e.key === 'Escape' && host.quickActionsOpen) {
    e.preventDefault();
    setQuickActionsOpen(host, false);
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
  const bindings = liveShortcutBindings();
  const focus = shortcutFocus(e);
  if (isCommandPaletteShortcutKey(e, APPLE_PLATFORM, bindings, focus)) {
    e.preventDefault();
    host.shortcutsOpen = false;
    host.commandPaletteOpen = !host.commandPaletteOpen;
    return;
  }
  if (
    isCopilotOverlayShortcutKey(e, APPLE_PLATFORM, bindings, focus) &&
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
  if (runKeyboardPaletteAction(host, item.actionId, navigateShellPath)) return;
  if (item.actionId === 'open-copilot') {
    if (!host.featureFlags.copilot) return;
    openFullCopilot(host);
    return;
  }
  if (item.actionId === 'reveal-toolbar-control') {
    runHiddenToolbarPaletteItem(host, item.id);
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
  if (host.shownWorkspaceAccess === 'farm') {
    sectionRouteMemory.record(currentLocationSnapshot().hash, sectionMemoryScope());
  }
  navigateHash(item.href);
  applyShellHash(host);
}
