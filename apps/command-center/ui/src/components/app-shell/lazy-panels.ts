import {
  DEFAULT_EXECUTION_PLAN_TAB,
  resolvePlanTabFromParams,
} from '@farmslot/protocol/surfaces/view-links';

import { createLazyViewRegistry } from '../../utils/lazy-views.js';
import { hashParams } from '../../utils/url-state.js';
import type { ShellRoute } from '../app-shell-nav-model.js';

import {
  setLoadedAccountMenuModule,
  setLoadedCommandPaletteBuilder,
  setLoadedCopilotOverlayDrawerModule,
  setLoadedPairingModule,
  setLoadedQuickActionsMenuModule,
  setLoadedVersionDetailsModule,
} from './lazy-modal-bridges.js';
import type { AppShellHost } from './types.js';

export type ShellLazyPanelKey =
  | 'home'
  | 'fleet'
  | 'terminal-split'
  | 'terminal-launch'
  | 'dispatch'
  | 'plan'
  | 'prs'
  | 'decisions'
  | 'slot'
  | 'runs'
  | 'run'
  | 'run-compare'
  | 'family'
  | 'intelligence'
  | 'analytics'
  | 'evals'
  | 'finetune'
  | 'devices'
  | 'copilot'
  | 'native'
  | 'member'
  | 'config'
  | 'import'
  | 'drops'
  | 'doctor'
  | 'settings-interface'
  | 'settings-shortcuts'
  | 'settings-subscriptions'
  | 'command-palette'
  | 'keyboard-shortcuts'
  | 'whats-new'
  | 'pairing'
  | 'version-details'
  | 'account-menu'
  | 'github-sign-in'
  | 'gateway-switcher'
  | 'quick-actions-menu'
  | 'copilot-overlay-drawer'
  | 'update-banner'
  | 'file-transfer-banner';

export const shellLazyPanels = createLazyViewRegistry<ShellLazyPanelKey>({
  home: {
    label: 'Home',
    tagName: 'progress-home',
    load: () => import('../front-door/progress-home.js'),
  },
  fleet: {
    label: 'Fleet',
    tagName: 'fleet-canvas',
    load: () => import('../fleet-map/fleet-canvas.js'),
  },
  'terminal-split': {
    label: 'Terminal',
    tagName: 'terminal-split-view',
    load: () => import('../terminal/split-view.js'),
  },
  'terminal-launch': {
    label: 'New Terminal',
    tagName: 'terminal-launch-view',
    load: () => import('../terminal/terminal-launch-view.js'),
  },
  dispatch: {
    label: 'Dispatch',
    tagName: 'dispatch-wizard',
    load: () => import('../dispatch/dispatch-wizard.js'),
  },
  plan: {
    label: 'Execution Plan',
    tagName: 'execution-plan-panel',
    load: () => import('../plan/execution-plan-panel.js'),
  },
  prs: {
    label: 'Pull Requests',
    tagName: 'pr-board',
    load: () => import('../pr-dashboard/pr-board.js'),
  },
  decisions: {
    label: 'Needs You',
    tagName: 'decision-inbox',
    load: () => import('../decisions/decision-inbox.js'),
  },
  slot: {
    label: 'Slot Workspace',
    tagName: 'slot-view',
    load: () => import('../slot-view/slot-view.js'),
  },
  runs: {
    label: 'Runs',
    tagName: 'run-list',
    load: () => import('../runs/run-list.js'),
  },
  run: {
    label: 'Run Detail',
    tagName: 'run-detail',
    load: () => import('../runs/run-detail.js'),
  },
  'run-compare': {
    label: 'Run Compare',
    tagName: 'run-compare',
    load: () => import('../runs/run-compare.js'),
  },
  family: {
    label: 'Family Observability',
    tagName: 'family-observability',
    load: () => import('../runs/family-observability.js'),
  },
  intelligence: {
    label: 'Intelligence Incidents',
    tagName: 'intelligence-incidents-panel',
    load: () => import('../intelligence-audit/intelligence-incidents-panel.js'),
  },
  analytics: {
    label: 'Analytics',
    tagName: 'analytics-panel',
    load: () => import('../analytics/analytics-shell.js'),
  },
  evals: {
    label: 'Evals',
    tagName: 'eval-cockpit',
    load: () => import('../evals/eval-cockpit.js'),
  },
  finetune: {
    label: 'Fine-Tune',
    tagName: 'finetune-page',
    load: () => import('../finetune/finetune-page.js'),
  },
  devices: {
    label: 'Devices',
    tagName: 'device-hub',
    load: () => import('../device-hub/device-hub.js'),
  },
  copilot: {
    label: 'Co-Pilot',
    tagName: 'chat-panel',
    load: () => import('../chat/chat-panel.js'),
  },
  native: {
    label: 'Chat',
    tagName: 'native-session-view',
    load: () => import('../chat/native-session-view.js'),
  },
  member: {
    label: 'Your workspace',
    tagName: 'member-workspace',
    load: () => import('../member/member-workspace.js'),
  },
  config: {
    label: 'Settings',
    tagName: 'config-panel',
    load: () => import('../config/config-panel.js'),
  },
  import: {
    label: 'Import',
    tagName: 'project-import-panel',
    load: () => import('../project-packs/project-import-panel.js'),
  },
  drops: {
    label: 'Drops',
    tagName: 'clipboard-panel',
    load: () => import('../clipboard/clipboard-panel.js'),
  },
  doctor: {
    label: 'Gateway Doctor',
    tagName: 'gateway-doctor',
    load: () => import('../doctor/gateway-doctor.js'),
  },
  'settings-interface': {
    label: 'Interface & Toolbar',
    tagName: 'interface-toolbar-settings',
    load: () => import('../config/interface-toolbar-settings.js'),
  },
  'settings-shortcuts': {
    label: 'Shortcuts',
    tagName: 'keyboard-shortcuts-settings',
    load: () => import('../config/keyboard-shortcuts-settings.js'),
  },
  'settings-subscriptions': {
    label: 'Subscriptions',
    tagName: 'subscriptions-panel',
    load: () => import('../config/subscriptions-panel.js'),
  },
  'command-palette': {
    label: 'Command Palette',
    load: async () => {
      const [, model] = await Promise.all([
        import('../shared/command-palette.js'),
        import('../shared/command-palette-model.js'),
      ]);
      setLoadedCommandPaletteBuilder(model.buildCommandPaletteItems);
    },
  },
  'keyboard-shortcuts': {
    label: 'Keyboard Shortcuts',
    tagName: 'keyboard-shortcuts-modal',
    load: () => import('../shared/keyboard-shortcuts-modal.js'),
  },
  'whats-new': {
    label: "What's New",
    tagName: 'whats-new-modal',
    load: () => import('../shared/whats-new-modal.js'),
  },
  pairing: {
    label: 'Gateway Connection',
    load: async () => {
      const [controller, renderers] = await Promise.all([
        import('./pairing-controller.js'),
        import('./pairing-renderers.js'),
      ]);
      setLoadedPairingModule({
        openPairingPanel: controller.openPairingPanel,
        renderPairingPanel: renderers.renderPairingPanel,
      });
    },
  },
  'version-details': {
    label: 'Version Details',
    load: async () => {
      const mod = await import('./version-details-modal.js');
      setLoadedVersionDetailsModule({
        renderVersionDetailsModalContent: mod.renderVersionDetailsModalContent,
      });
    },
  },
  'account-menu': {
    label: 'Account Menu',
    load: async () => {
      const mod = await import('./account-menu.js');
      setLoadedAccountMenuModule({ renderAccountMenu: mod.renderAccountMenu });
    },
  },
  'github-sign-in': {
    label: 'GitHub sign-in',
    tagName: 'github-sign-in',
    load: () => import('./github-sign-in.js'),
  },
  'gateway-switcher': {
    label: 'Saved gateways',
    tagName: 'gateway-switcher',
    load: () => import('../shared/gateway-switcher.js'),
  },
  'quick-actions-menu': {
    label: 'Quick Actions',
    load: async () => {
      const mod = await import('./quick-actions-menu.js');
      setLoadedQuickActionsMenuModule({ renderQuickActionsMenu: mod.renderQuickActionsMenu });
    },
  },
  'copilot-overlay-drawer': {
    label: 'Co-Pilot Overlay',
    load: async () => {
      const mod = await import('./copilot-overlay-drawer.js');
      setLoadedCopilotOverlayDrawerModule({
        renderCopilotOverlayDrawer: mod.renderCopilotOverlayDrawer,
      });
    },
  },
  'update-banner': {
    label: 'Update Banner',
    tagName: 'update-banner',
    load: () => import('../shared/update-banner.js'),
  },
  'file-transfer-banner': {
    label: 'File Transfers',
    tagName: 'file-transfer-progress-banner',
    load: () => import('../shared/file-transfer-progress-banner.js'),
  },
});

const STATIC_ROUTE_LAZY_KEYS: Partial<Record<ShellRoute, ShellLazyPanelKey>> = {
  home: 'home',
  fleet: 'fleet',
  copilot: 'copilot',
  native: 'native',
  devices: 'devices',
  dispatch: 'dispatch',
  plan: 'plan',
  roadmap: 'plan',
  backlog: 'plan',
  'work-graphs': 'plan',
  prs: 'prs',
  decisions: 'decisions',
  runs: 'runs',
  drops: 'drops',
  run: 'run',
  family: 'family',
  'run-compare': 'run-compare',
  evals: 'evals',
  finetune: 'finetune',
  intelligence: 'intelligence',
  analytics: 'analytics',
  config: 'config',
  import: 'import',
  doctor: 'doctor',
  slot: 'slot',
};

export function lazyPanelKeyForRoute(
  route: ShellRoute,
  terminalLaunchParam = '',
): ShellLazyPanelKey | null {
  if (route === 'terminal') {
    return terminalLaunchParam ? 'terminal-launch' : 'terminal-split';
  }
  return STATIC_ROUTE_LAZY_KEYS[route] ?? null;
}

/**
 * Starts loading the active route's lazy module(s) immediately on hash/state
 * transitions so deep links fetch in parallel with gateway hydration.
 */
export function preloadShellRoutePanel(
  host: Pick<AppShellHost, 'route' | 'terminalLaunchParam' | 'shownWorkspaceAccess'>,
): void {
  // Until a workspace is known the address is not resolved, and `route` is only its initial value.
  if (host.shownWorkspaceAccess === 'none') return;
  if (host.shownWorkspaceAccess === 'native' || host.shownWorkspaceAccess === 'member') {
    void shellLazyPanels.load(host.route === 'prs' ? 'member' : 'native');
    return;
  }
  const key = lazyPanelKeyForRoute(host.route, host.terminalLaunchParam);
  if (!key) return;
  void shellLazyPanels.load(key);
  if (host.route === 'plan') {
    const tab = resolvePlanTabFromParams(hashParams(), DEFAULT_EXECUTION_PLAN_TAB);
    void import('../plan/execution-plan-lazy-tabs.js').then(({ executionPlanLazyTabs }) =>
      executionPlanLazyTabs.load(tab),
    );
  }
}

let primaryCopilotPreloadScheduled = false;

/**
 * Once the primary Co-Pilot is observed, warm the drawer and its chat panel in the background so
 * ⌘J / ✦ opens straight into the primary conversation (cold start stays untouched).
 */
export function preloadPrimaryCopilotDrawer(
  host: Pick<AppShellHost, 'pinnedCopilotSession' | 'featureFlags' | 'shownWorkspaceAccess'>,
): void {
  if (!host.pinnedCopilotSession || host.shownWorkspaceAccess !== 'farm') return;
  if (!host.featureFlags.copilotOverlay) return;
  if (primaryCopilotPreloadScheduled) return;
  primaryCopilotPreloadScheduled = true;
  setTimeout(() => {
    void shellLazyPanels.load('copilot-overlay-drawer');
    void shellLazyPanels.load('copilot');
  }, 1500);
}
