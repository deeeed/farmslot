import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { litBinding, litText } from '../testing/lit-text.js';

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
const { shellActivityForHost } = await import('./app-shell/activity-bar.js');
const { renderQuickActionsLauncher } = await import('./app-shell/quick-actions-renderers.js');
const { renderQuickActionsMenu } = await import('./app-shell/quick-actions-menu.js');
const { renderCommandPalette } = await import('./app-shell/overlays-renderers.js');
const { FARM_NAV_FIELD } = await import('../utils/sidebar-view-state.js');
const { shellLazyPanels } = await import('./app-shell/lazy-panels.js');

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

test('connected sidebar renders the primary routes, full-height Pinned Workspaces, and a footer Settings button', () => {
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

  const rendered = litText(renderShellSidebar(host as never, { activeCount: 3, failedCount: 2 }));
  const sections = [...rendered.matchAll(/data-sidebar-section="?([a-z-]+)/g)].map((m) => m[1]);
  assert.deepEqual(sections, [
    'home',
    'fleet',
    'decisions',
    'terminal',
    'plan',
    'runs',
    'prs',
    'drops',
    'evals',
    'config',
  ]);
  // Every link draws an outline icon, and the nine numbered ones show the key a browser tab gets.
  const icons = rendered
    .split('data-sidebar-section=')
    .slice(1)
    .map((link) => /<svg width="16" height="16"[^>]*>\s*<path d="?(M[^">]+)/.exec(link)?.[1]);
  assert.ok(icons.every(Boolean), `every link has an icon: ${icons.join(' | ')}`);
  assert.equal(new Set(icons).size, icons.length, 'and its own one');
  assert.equal(rendered.match(/class="fa-nav-shortcut"/g)?.length, 9);
  assert.match(rendered, /Home · Alt\+1/);
  assert.match(rendered, /Fleet · Alt\+2/);
  assert.match(rendered, /Evals · Alt\+9/);
  assert.match(
    rendered,
    /data-sidebar-section="?runs[\s\S]*?sidebar-running">3<[\s\S]*?sidebar-failed">2</,
  );
  assert.match(rendered, /\.fa-run-counts \{\s*background: #4f46e5;\s*color: #fff;/);
  // The sidebar badges the shell's Needs You count, the same one every other badge shows.
  assert.match(rendered, /data-testid="sidebar-needs-you-badge"[^>]*>2</);
  const dropsIndex = rendered.indexOf('data-sidebar-section=drops');
  const pinnedIndex = rendered.indexOf('data-testid="sidebar-pinned-region"');
  const settingsIndex = rendered.indexOf('data-testid="sidebar-settings"');
  assert.ok(dropsIndex < pinnedIndex && pinnedIndex < settingsIndex);
  assert.doesNotMatch(rendered, /data-sidebar-group="secondary"/);
  assert.doesNotMatch(rendered, /52vh/);
  // The logo link is styled by class only, so its hover rule applies.
  const brand = rendered.match(/<a\b[^>]*?title="Farmslot Command Center"[^>]*/)?.[0];
  assert.match(brand ?? '', /class="fa-brand-link"/);
  assert.doesNotMatch(brand ?? '', /\sstyle=/);
  assert.match(rendered, /fa-sidebar-scroll \{\s*flex: 1;\s*min-height: 0;\s*overflow-y: auto;/);
});

test('a farm without projects keeps its farm tabs behind one section until a project arrives', async () => {
  const host = createShellFixture({
    connection: 'connected',
    shownWorkspaceAccess: 'farm',
    route: 'home',
    _sidebarExpanded: true,
    needsYouCount: 0,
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
    featureFlags: { copilot: true, devices: true, drops: true, alphaFeatures: false },
    projectCount: 0,
    requestUpdate: () => undefined,
  });
  const render = () =>
    litText(renderShellSidebar(host as never, { activeCount: 0, failedCount: 0 }));
  const sections = (rendered: string) =>
    [...rendered.matchAll(/data-sidebar-section="?([a-z-]+)/g)].map((m) => m[1]);
  const core = ['home', 'decisions', 'terminal', 'prs', 'drops'];

  render();
  await import('./app-shell/farm-setup-nav.js');
  const closed = render();
  assert.deepEqual(sections(closed), [...core, 'config']);
  assert.match(closed, /aria-expanded="?false[\s\S]*?Set up Runs and Farms/);

  const params = new URLSearchParams();
  FARM_NAV_FIELD.write(params, true);
  Object.defineProperty(globalThis, 'location', {
    value: { hash: `#home?${params}` },
    configurable: true,
  });
  const open = render();
  Reflect.deleteProperty(globalThis, 'location');
  assert.deepEqual(sections(open), [
    ...core,
    'fleet',
    'plan',
    'runs',
    'evals',
    'dispatch',
    'devices',
    'config',
  ]);
  assert.match(open, /href="#import"/);

  host.projectCount = 1;
  const unlocked = render();
  assert.ok(sections(unlocked).includes('runs') && sections(unlocked).includes('fleet'));
  assert.doesNotMatch(unlocked, /Set up Runs and Farms/);
});

const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 10, minute)).toISOString();

function needsYouShell() {
  const gate = {
    id: 'gate',
    type: 'engine_human_gate',
    slotId: null,
    title: 'gate',
    description: '',
    context: {},
    actions: [],
    createdAt: at(1),
    runMeta: { runId: 'r1', flowType: 'dev', ticketOrPr: 'DEMO-1' },
  };
  const retro = { ...gate, id: 'retro', type: 'retrospective', runMeta: undefined };
  const run = (id: string, decisions: unknown[]) => ({
    id,
    familyId: id,
    lane: 'production',
    flowType: 'dev',
    status: 'human-gating',
    project: 'shop',
    ticketOrPr: 'DEMO-1',
    summary: `Run ${id}`,
    branch: `feat/${id}`,
    taskFile: null,
    slotId: null,
    steps: [],
    decisions,
    createdAt: at(0),
    updatedAt: at(0),
  });
  const chat = {
    id: 'chat-1',
    executionNodeId: 'mac-1',
    cwd: '/work/shop',
    state: 'waiting',
    name: 'chat',
    pendingRequestSince: at(0),
  };
  return createShellFixture({
    connection: 'connected',
    shownWorkspaceAccess: 'farm',
    route: 'fleet',
    _sidebarExpanded: true,
    needsYouCount: 0,
    violationCount: 0,
    decisions: [gate, retro],
    runs: [run('r1', [gate]), run('r2', [])],
    fleetSlots: [],
    pinnedSlots: [],
    pinnedNativeSessionsByKey: new Map([['mac-1:chat-1', chat]]),
    pinnedCopilotSession: null,
    pinnedCopilotQuery: { state: { status: 'ready' } },
    copilotNeedsAttention: false,
    tmuxWorkers: [],
    globalFilters: { projects: [], machines: [] },
    workerObservation: { status: 'ready' },
    workerReadDelay: { current: undefined },
    updateStatus: null,
    quickActionsOpen: false,
    commandPaletteOpen: true,
    featureFlags: { copilot: true, copilotOverlay: false, devices: true, drops: true },
  });
}

test('the shell rederives Needs You from each queue input and every badge shows that count', async () => {
  const app = needsYouShell();
  const willUpdate = Reflect.get(FarmApp.prototype, 'willUpdate');
  // A waiting chat, the gate (its run r1 counts once), and gated run r2; not the retrospective.
  Reflect.apply(willUpdate, app, [new Map([['decisions', []]])]);
  assert.equal(app.needsYouCount, 3);
  for (const input of [
    'decisions',
    'runs',
    'globalFilters',
    'fleetSlots',
    'pinnedNativeSessionsByKey',
    'pinnedCopilotSession',
  ]) {
    app.needsYouCount = -1;
    Reflect.apply(willUpdate, app, [new Map([[input, undefined]])]);
    assert.equal(app.needsYouCount, 3, `${input} change rederives the count`);
  }
  app.needsYouCount = -1;
  Reflect.apply(willUpdate, app, [new Map([['violationCount', 0]])]);
  assert.equal(app.needsYouCount, -1, 'an unrelated change keeps the derived count');
  app.needsYouCount = 3;

  const sidebar = litText(renderShellSidebar(app as never, { activeCount: 2, failedCount: 0 }));
  assert.match(sidebar, /data-testid="sidebar-needs-you-badge"[^>]*>3</);
  assert.equal(shellActivityForHost(app as never, []).needsYou, 3);
  assert.match(
    litText(renderQuickActionsLauncher(app as never)),
    /data-testid="quick-actions-pending">3</,
  );
  assert.match(
    litText(renderQuickActionsMenu(app as never)),
    /#decisions[\s\S]*?data-testid="quick-action-badge">3</,
  );
  // The real palette builder, registered by its lazy loader, renders Needs You with the count.
  await shellLazyPanels.load('command-palette');
  const items = litBinding(renderCommandPalette(app as never), '.items=');
  const needsYou = Array.isArray(items)
    ? items.find((item) => Reflect.get(item, 'id') === 'nav:decisions')
    : undefined;
  assert.deepEqual(
    [Reflect.get(needsYou, 'title'), Reflect.get(needsYou, 'badge')],
    ['Needs You', '3 pending'],
  );
});
