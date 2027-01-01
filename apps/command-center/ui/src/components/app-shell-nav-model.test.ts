import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultFeatureFlags, type Run, type RunStep } from '@farmslot/protocol';

import { filterRunList } from './runs/run-list-model.js';
import {
  activeSidebarRuns,
  clampSidebarWidth,
  contentClassForRoute,
  isShellRouteEnabled,
  knownProjectCount,
  navItemTitle,
  normalizeShellHashPath,
  parseStoredSidebarWidth,
  SHELL_NAV_ITEMS,
  sidebarPreviewSteps,
  sidebarRunCounts,
  sidebarRunRoute,
  sidebarRunSummary,
  visibleShellNavSections,
} from './app-shell-nav-model.js';

function run(id: string, status: Run['status'], overrides: Partial<Run> = {}): Run {
  return {
    id,
    familyId: id,
    lane: 'production',
    flowType: 'fix-bug',
    status,
    project: 'demo',
    ticketOrPr: 'DEMO-1',
    slotId: null,
    branch: null,
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: {},
    createdAt: '2026-06-01T00:00:00Z',
    updatedAt: '2026-06-01T00:00:00Z',
    ...overrides,
  } as Run;
}

function step(name: string, status: RunStep['status'], detail?: string): RunStep {
  return { name, status, detail } as RunStep;
}

test('sidebar width parser clamps stored values', () => {
  assert.equal(parseStoredSidebarWidth(null), 260);
  assert.equal(parseStoredSidebarWidth('20'), 180);
  assert.equal(parseStoredSidebarWidth('999'), 420);
  assert.equal(clampSidebarWidth(277.6), 278);
});

test('sidebar counts split Running and Failed while attention keeps both', () => {
  const noFilters = { projects: [], machines: [] };
  const held = run('held', 'failed', {
    steps: [{ name: 'complete', status: 'failed', outputs: { gatePrerequisiteRefusal: {} } }],
  });
  const runs = [
    run('a', 'monitoring'),
    held,
    run('b', 'failed'),
    run('c', 'done'),
    run('d', 'cancelled'),
    run('e', 'fixing'),
    run('f', 'blocked'),
  ];
  assert.deepEqual(sidebarRunCounts(runs, noFilters, []), { activeCount: 3, failedCount: 2 });
  const sidebar = activeSidebarRuns(runs, noFilters, [], Number.MAX_SAFE_INTEGER);
  assert.deepEqual(
    sidebar.map((r) => r.id),
    ['a', 'held', 'b', 'e', 'f'],
  );
  assert.deepEqual(
    sidebar.filter((r) => r.status !== 'failed').map((r) => r.id),
    filterRunList({
      familyFilter: '',
      familyRuns: null,
      tagFilter: '',
      tagRuns: null,
      runs,
      globalFilters: noFilters,
      slotMachines: new Map(),
      tab: 'active',
      statusFilter: 'all',
      flowFilter: '',
      laneFilter: '',
      searchQuery: '',
      sortBy: 'newest',
    }).map((r) => r.id),
  );
  assert.deepEqual(
    activeSidebarRuns([run('a', 'monitoring'), run('b', 'preparing')], noFilters, [], 1).map(
      (r) => r.id,
    ),
    ['a'],
  );
});

test('sidebar run route opens assigned slot and falls back to run detail', () => {
  assert.equal(sidebarRunRoute(run('run-1', 'monitoring', { slotId: 'mac-1' })), '#slot/mac-1');
  assert.equal(sidebarRunRoute(run('run/2', 'slot-finding')), '#run/run/2');
  assert.equal(
    sidebarRunRoute(run('failed-run', 'failed', { slotId: 'mac-1' })),
    '#run/failed-run',
  );
});

test('sidebar summary prefers run summary then active step detail', () => {
  assert.equal(
    sidebarRunSummary(run('a', 'monitoring', { summary: 'Fix flaky login' })),
    'Fix flaky login',
  );
  assert.equal(
    sidebarRunSummary(
      run('b', 'monitoring', {
        steps: [step('prepare', 'done'), step('verify', 'running', 'CDP pass')],
      }),
    ),
    'CDP pass',
  );
  assert.equal(sidebarRunSummary(run('c', 'monitoring', { branch: 'fix/demo' })), 'fix/demo');
});

test('sidebar preview steps centers around the running step', () => {
  const steps = [
    step('a', 'done'),
    step('b', 'done'),
    step('c', 'running'),
    step('d', 'pending'),
    step('e', 'pending'),
    step('f', 'pending'),
  ];
  assert.deepEqual(
    sidebarPreviewSteps(steps, 3).map((s) => s.name),
    ['b', 'c', 'd'],
  );
});

test('nav renames Terminals to Sessions, aliases #sessions to #terminal, and removes stale Cmd/Ctrl+K label from Co-Pilot', () => {
  const sessionsItem = SHELL_NAV_ITEMS.find((item) => item.route === 'terminal');
  assert.ok(sessionsItem);
  assert.equal(sessionsItem.label, 'Sessions');
  assert.equal(navItemTitle(sessionsItem), 'Sessions');
  assert.equal(
    SHELL_NAV_ITEMS.some((item) => item.label === 'Terminals'),
    false,
  );

  const copilotItem = SHELL_NAV_ITEMS.find((item) => item.route === 'copilot');
  assert.ok(copilotItem);
  assert.equal(copilotItem.label, 'Co-Pilot');
  assert.equal(copilotItem.shortcut, undefined);
  assert.equal(navItemTitle(copilotItem), 'Co-Pilot');
  assert.equal(navItemTitle({ label: 'Search', shortcut: '⌘K' }), 'Search · ⌘K');

  assert.equal(normalizeShellHashPath('sessions'), 'terminal');
  assert.equal(normalizeShellHashPath('sessions/macwork-mm-1'), 'terminal/macwork-mm-1');
  assert.equal(normalizeShellHashPath('chat'), 'native');
  assert.equal(normalizeShellHashPath('chat/sess-1'), 'native/sess-1');
  assert.equal(normalizeShellHashPath('terminal'), 'terminal');
  assert.equal(normalizeShellHashPath('terminal/macwork-mm-1'), 'terminal/macwork-mm-1');
  assert.equal(normalizeShellHashPath('runs'), 'terminal');
  assert.equal(normalizeShellHashPath('runs/compare'), 'runs/compare');
  assert.equal(normalizeShellHashPath('native'), 'native');
  assert.equal(normalizeShellHashPath('copilot'), 'copilot');
});

test('primary sidebar leads with Home, keeps the numbered routes and moves the rest to Quick Actions / ⌘K', () => {
  const defaults = defaultFeatureFlags();
  const connected = visibleShellNavSections('connected', defaults);

  assert.deepEqual(
    connected.primary.map((item) => item.route),
    ['home', 'fleet', 'decisions', 'terminal', 'plan', 'runs', 'prs', 'drops', 'evals'],
  );
  assert.deepEqual(
    connected.primary.map((item) => item.label),
    ['Home', 'Fleet', 'Needs You', 'Sessions', 'Plan', 'Runs', 'PRs', 'Drops', 'Evals'],
  );
  assert.deepEqual(
    connected.secondary.map((item) => item.route),
    ['copilot', 'dispatch', 'config', 'devices', 'doctor'],
  );
  assert.equal(connected.secondary.find((item) => item.route === 'config')?.label, 'Settings');

  // Plan remains graduated out of Alpha immediately after Sessions.
  const planItem = connected.primary.find((item) => item.route === 'plan');
  assert.ok(planItem);
  assert.equal(planItem.maturity, undefined);

  // When disconnected, Setup appears first in primary before Home; once connected it hides.
  const disconnected = visibleShellNavSections('disconnected', defaults);
  assert.equal(disconnected.primary[0]?.route, 'onboarding');
  assert.equal(disconnected.primary[1]?.route, 'home');

  // Enabling alpha features appends remaining alpha routes in secondary without restoring removed planning menus.
  const withAlpha = visibleShellNavSections('connected', { ...defaults, alphaFeatures: true });
  assert.deepEqual(
    withAlpha.primary.map((item) => item.route),
    ['home', 'fleet', 'decisions', 'terminal', 'plan', 'runs', 'prs', 'drops', 'evals'],
  );
  assert.equal(
    withAlpha.secondary.some((item) => ['roadmap', 'backlog', 'work-graphs'].includes(item.route)),
    false,
  );
  assert.ok(withAlpha.secondary.some((item) => item.route === 'analytics'));
});

test('isShellRouteEnabled gates copilot, devices, drops/clipboard, and alpha routes on feature flags', () => {
  const defaults = defaultFeatureFlags();
  assert.equal(isShellRouteEnabled('copilot', defaults), true);
  assert.equal(isShellRouteEnabled('devices', defaults), true);
  assert.equal(isShellRouteEnabled('drops', defaults), true);
  assert.equal(isShellRouteEnabled('clipboard', defaults), true);
  assert.equal(isShellRouteEnabled('fleet', defaults), true);
  assert.equal(isShellRouteEnabled('evals', defaults), true);
  assert.equal(isShellRouteEnabled('violations', defaults), false);
  // Legacy planning alias routes remain reachable even with alphaFeatures disabled so they normalize to #plan.
  assert.equal(isShellRouteEnabled('roadmap', defaults), true);
  assert.equal(isShellRouteEnabled('backlog', defaults), true);
  assert.equal(isShellRouteEnabled('work-graphs', defaults), true);

  assert.equal(isShellRouteEnabled('copilot', { ...defaults, copilot: false }), false);
  assert.equal(isShellRouteEnabled('devices', { ...defaults, devices: false }), false);
  assert.equal(isShellRouteEnabled('drops', { ...defaults, drops: false }), false);
  assert.equal(isShellRouteEnabled('clipboard', { ...defaults, drops: false }), false);
  assert.equal(isShellRouteEnabled('analytics', { ...defaults, alphaFeatures: true }), true);
  assert.equal(isShellRouteEnabled('violations', { ...defaults, alphaFeatures: true }), true);
});

test('#settings, #settings/<path>, and #inbox alias onto Settings and the Decisions inbox', () => {
  assert.equal(normalizeShellHashPath('settings'), 'config');
  assert.equal(normalizeShellHashPath('settings/interface'), 'config/interface');
  assert.equal(normalizeShellHashPath('inbox'), 'decisions');
  assert.equal(normalizeShellHashPath('config'), 'config');
  assert.equal(normalizeShellHashPath('doctor'), 'doctor');
});

test('config and doctor routes receive fa-content--stacked so settings tabs stay height-bounded', () => {
  assert.equal(contentClassForRoute('config'), 'fa-content fa-content--stacked');
  assert.equal(contentClassForRoute('doctor'), 'fa-content fa-content--stacked');
  assert.equal(contentClassForRoute('fleet'), 'fa-content');
});

test('no projects is believed only from a gateway that has answered', () => {
  const state = (projects: string[], answered: boolean, failed = false) => ({
    projectDefaultBranches: Object.fromEntries(projects.map((name) => [name, 'main'])),
    hydrated: { projects: answered },
    bootstrapFailed: { projects: failed },
  });
  assert.equal(knownProjectCount(state([], false), null), null);
  assert.equal(knownProjectCount(state([], true), null), 0);
  assert.equal(knownProjectCount(state([], true, true), null), null, 'a failed read');
  assert.equal(knownProjectCount(state([], false), 2), 2, 'a reconnect');
  assert.equal(knownProjectCount(state(['shop'], true), 0), 1);
});
