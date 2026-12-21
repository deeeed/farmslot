import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litText } from '../testing/lit-text.js';

import {
  renderAppShellNoAccessStyles,
  renderAppShellOnboardingStyles,
} from './app-shell-styles.js';

for (const child of [
  './shared/gateway-connection-indicator.js',
  './shared/summary-bar.js',
  './shared/global-filter-bar.js',
  './shared/hydrating-placeholder.js',
  './shared/update-banner.js',
  './shared/notification-tray.js',
  './shared/whats-new-modal.js',
  './shared/file-transfer-progress-banner.js',
  './fleet-map/fleet-canvas.js',
  './terminal/split-view.js',
  './terminal/terminal-launch-view.js',
  './dispatch/dispatch-wizard.js',
  './plan/execution-plan-panel.js',
  './backlog/backlog-panel.js',
  './roadmap/roadmap-panel.js',
  './work-graph/work-graph-panel.js',
  './pr-dashboard/pr-board.js',
  './decisions/decision-inbox.js',
  './slot-view/slot-view.js',
  './runs/run-list.js',
  './runs/run-detail.js',
  './runs/run-pipeline-mini.js',
  './runs/run-compare.js',
  './runs/family-observability.js',
  './intelligence-audit/intelligence-incidents-panel.js',
  './analytics/analytics-shell.js',
  './evals/eval-cockpit.js',
  './finetune/finetune-page.js',
  './device-hub/device-hub.js',
  './chat/chat-panel.js',
  './config/config-panel.js',
  './doctor/gateway-doctor.js',
]) {
  mock.module(child, { namedExports: {} });
}

let desktopClient = false;
mock.module('../desktop-connection.js', {
  namedExports: {
    getDesktopConnection: () => null,
    isDesktopClient: () => desktopClient,
  },
});
mock.module('../gateway-client.js', {
  namedExports: {
    gateway: {
      authError: null,
      authCredentialKind: 'none',
      connectionState: 'disconnected',
      gatewayUrl: '',
      presentedSignInProof: false,
      signInMethods: null,
    },
  },
});
mock.module('../resource-cache.js', {
  namedExports: {
    dismissDeletedDraftNotice: () => undefined,
    getDeletedDraftCount: () => 0,
    getEditorDrafts: () => [],
    getEditorDraftScopeId: () => '',
    getResourceCache: () => undefined,
    getResourceIsGlobalAdmin: () => false,
    getResourceNativeOwnerId: () => undefined,
    getResourceWorkspaceAccess: () => 'none',
    getResourceWorkspaceKey: () => '',
    subscribeResourceCache: () => () => undefined,
  },
});
mock.module('../state.js', {
  namedExports: {
    getState: () => ({}),
    isFullyHydrated: () => false,
    subscribe: () => () => undefined,
  },
});
mock.module('../utils/feature-flags.js', {
  namedExports: {
    FEATURE_FLAGS_CHANGED: 'farmslot-feature-flags-changed',
    getFeatureFlags: () => ({
      copilot: true,
      copilotOverlay: true,
      devices: true,
      drops: true,
      alphaFeatures: false,
    }),
  },
});
mock.module('../utils/pinned-slots.js', {
  namedExports: {
    PINNED_SLOTS_CHANGED: 'pinned-slots-changed',
    COPILOT_PIN_KEY: 'copilot',
    copilotSidebarPinIndex: () => 0,
    pinnedWorkspaceKey: () => '',
    // Storage primitives behind the lazily loaded pin edit module.
    isSlotPinned: () => false,
    isWorkspacePin: () => true,
    isWorkspacePinned: () => false,
    readRaw: () => [],
    readWithCopilot: () => [],
    sameTarget: () => false,
    PINNED_SLOTS_STORAGE_KEY: 'pinned-slots',
    readPinsCopy: () => ({ pins: [] }),
    defaultNativeSessionPinLabel: () => 'Native',
    isCopilotNativePin: () => false,
    listPinnedNativeSessions: () => [],
    listPinnedSlots: () => [],
    listPinnedWorkspaces: () => [],
    unpinWorkspace: () => undefined,
  },
});

const { FarmApp } = await import('./app-shell.js');
const { renderShellSidebar } = await import('./app-shell/sidebar-renderers.js');

function createShellFixture(overrides: Record<string, unknown> = {}) {
  const app = Object.create(FarmApp.prototype) as Record<string, unknown>;
  const fields: Record<string, unknown> = {
    connection: 'disconnected',
    shownWorkspaceAccess: 'none',
    route: 'onboarding',
    onboardingConnectInput: '',
    onboardingError: '',
    authAttempted: false,
    authSaveError: '',
    authUsernameRequested: false,
    authUsername: '',
    authSecret: '',
    authSaving: false,
    authRememberMe: true,
    revokeTarget: null,
    signOutUnsavedDrafts: 0,
    accountMenuOpen: false,
    accountDevices: [],
    accountDevicesLoading: false,
    accountDevicesError: '',
    accountSignOutConfirming: false,
    accountSignOutBusy: false,
    _sidebarExpanded: false,
    _sidebarWidth: 260,
    ...overrides,
  };
  for (const [key, value] of Object.entries(fields)) {
    Object.defineProperty(app, key, { value, writable: true, configurable: true });
  }
  return app;
}

test('onboarding styles emit standalone farm-app container rules and scrollable .onboarding-shell', () => {
  const standalone = litText(renderAppShellOnboardingStyles());
  assert.match(standalone, /<style>/);
  assert.match(standalone, /farm-app\s*\{[^}]*display:\s*block;[^}]*height:\s*100%;/s);
  assert.match(standalone, /\.onboarding-shell\s*\{[^}]*height:\s*100%;[^}]*overflow:\s*auto;/s);
  assert.match(standalone, /\.onboarding-inner\s*\{[^}]*margin:\s*0 auto;/s);

  const embedded = litText(renderAppShellOnboardingStyles(true));
  assert.match(embedded, /<style>/);
  assert.match(embedded, /\.onboarding-shell\s*\{/);
  assert.doesNotMatch(embedded, /farm-app\s*\{/);

  const noAccess = litText(renderAppShellNoAccessStyles());
  assert.match(noAccess, /<style>/);
  assert.match(noAccess, /\.no-access-shell\s*\{[^}]*height:\s*100%;[^}]*overflow:\s*auto;/s);
});

test('disconnected first-connection workspace renders onboarding screen with its own style block', () => {
  desktopClient = false;
  const app = createShellFixture({ connection: 'disconnected', shownWorkspaceAccess: 'none' });
  const rendered = litText(
    (Reflect.get(app, 'renderWorkspace') as (this: unknown) => unknown).call(app),
  );

  assert.match(rendered, /<style>[\s\S]*\.onboarding-shell\s*\{[\s\S]*<\/style>/);
  assert.match(rendered, /farm-app\s*\{[^}]*display:\s*block;[^}]*height:\s*100%;/s);
  assert.match(rendered, /<section class="onboarding-shell">/);
  assert.match(rendered, /Connect Command Center to a Farmslot gateway/);
  assert.match(rendered, /https:\/\/farmslot\.io\/cc#connect=\.\.\./);
  assert.doesNotMatch(rendered, /fa-nav-btn/);
});

test('embedded onboarding route inside workspace emits onboarding rules without overriding farm-app layout', () => {
  desktopClient = false;
  const app = createShellFixture({
    connection: 'disconnected',
    shownWorkspaceAccess: 'farm',
    route: 'onboarding',
  });
  const rendered = litText(
    (Reflect.get(app, 'renderContent') as (this: unknown) => unknown).call(app),
  );

  assert.match(rendered, /<style>[\s\S]*\.onboarding-shell\s*\{[\s\S]*<\/style>/);
  assert.doesNotMatch(rendered, /farm-app\s*\{/);
  assert.match(rendered, /<section class="onboarding-shell">/);
});

test('connected account with no workspace access renders styled no-access shell', () => {
  desktopClient = false;
  const app = createShellFixture({ connection: 'connected', shownWorkspaceAccess: 'none' });
  const rendered = litText(
    (Reflect.get(app, 'renderWorkspace') as (this: unknown) => unknown).call(app),
  );

  assert.match(rendered, /<style>[\s\S]*\.no-access-shell\s*\{[\s\S]*<\/style>/);
  assert.match(rendered, /This account has no workspace access/);
  assert.match(rendered, /class="connection-card"/);
});

test('connected sidebar renders six primary routes, full-height Pinned Workspaces, and a footer Settings button', () => {
  const host = createShellFixture({
    connection: 'connected',
    shownWorkspaceAccess: 'farm',
    route: 'fleet',
    _sidebarExpanded: true,
    needsYouCount: 2,
    violationCount: 0,
    runs: [],
    fleetSlots: [],
    pinnedSlots: [],
    pinnedNativeSessionsByKey: new Map(),
    pinnedCopilotSession: null,
    pinnedCopilotQuery: { state: { status: 'ready' } },
    copilotNeedsAttention: false,
    tmuxWorkers: [],
    globalFilters: { projects: [], machines: [] },
    workerObservation: { status: 'ready' },
    workerReadDelay: { current: undefined },
    updateStatus: null,
    featureFlags: {
      copilot: true,
      copilotOverlay: true,
      devices: true,
      drops: true,
      alphaFeatures: false,
    },
  });

  const rendered = litText(renderShellSidebar(host as never, 3));
  const sections = [...rendered.matchAll(/data-sidebar-section="?([a-z-]+)/g)].map((m) => m[1]);
  assert.deepEqual(sections, [
    'fleet',
    'decisions',
    'terminal',
    'plan',
    'runs',
    'prs',
    'drops',
    'config',
  ]);
  assert.match(rendered, /data-sidebar-section="?runs[\s\S]*?fa-badge-count">3</);
  // The sidebar badges the shell's Needs You count, the same one every other badge shows.
  assert.match(rendered, /data-testid="sidebar-needs-you-badge"[^>]*>2</);
  const dropsIndex = rendered.indexOf('data-sidebar-section=drops');
  const pinnedIndex = rendered.indexOf('data-testid="sidebar-pinned-region"');
  const settingsIndex = rendered.indexOf('data-testid="sidebar-settings"');
  assert.ok(dropsIndex < pinnedIndex && pinnedIndex < settingsIndex);
  assert.doesNotMatch(rendered, /data-sidebar-group="secondary"/);
  assert.doesNotMatch(rendered, /52vh/);
  assert.match(rendered, /fa-sidebar-scroll \{\s*flex: 1;\s*min-height: 0;\s*overflow-y: auto;/);
});
