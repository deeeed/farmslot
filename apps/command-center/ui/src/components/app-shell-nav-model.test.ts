import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Run, RunStep } from '@farmslot/protocol';

import { filterRunList } from './runs/run-list-model.js';
import {
  activeSidebarRuns,
  clampSidebarWidth,
  isCopilotShortcutKey,
  navItemTitle,
  normalizeShellHashPath,
  parseStoredSidebarWidth,
  SHELL_NAV_ITEMS,
  sidebarPreviewSteps,
  sidebarRunRoute,
  sidebarRunSummary,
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

test('active sidebar runs follow the run list Active tab and cap the list', () => {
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
  const sidebar = activeSidebarRuns(runs, noFilters, [], Number.MAX_SAFE_INTEGER);
  assert.deepEqual(
    sidebar.map((r) => r.id),
    ['a', 'held', 'b', 'e', 'f'],
  );
  assert.deepEqual(
    sidebar.map((r) => r.id),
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

test('nav renames Terminals to Sessions, aliases #sessions to #terminal, and keeps Cmd/Ctrl+K Co-Pilot shortcut', () => {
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
  assert.equal(copilotItem.shortcut, '⌘K');
  assert.equal(navItemTitle(copilotItem), 'Co-Pilot (⌘K)');

  assert.equal(normalizeShellHashPath('sessions'), 'terminal');
  assert.equal(normalizeShellHashPath('sessions/macwork-mm-1'), 'terminal/macwork-mm-1');
  assert.equal(normalizeShellHashPath('terminal'), 'terminal');
  assert.equal(normalizeShellHashPath('terminal/macwork-mm-1'), 'terminal/macwork-mm-1');
  assert.equal(normalizeShellHashPath('copilot'), 'copilot');

  assert.equal(isCopilotShortcutKey({ key: 'k', metaKey: true }), true);
  assert.equal(isCopilotShortcutKey({ key: 'K', ctrlKey: true }), true);
  assert.equal(isCopilotShortcutKey({ key: 'j', metaKey: true }), false);
  assert.equal(isCopilotShortcutKey({ key: 'k', metaKey: true, shiftKey: true }), false);
  assert.equal(isCopilotShortcutKey({ key: 'k', metaKey: true, altKey: true }), false);
  assert.equal(isCopilotShortcutKey({ key: 'k' }), false);
});

test('Plan route is graduated out of Alpha immediately after Dispatch', () => {
  const dispatchIndex = SHELL_NAV_ITEMS.findIndex((item) => item.route === 'dispatch');
  const planIndex = SHELL_NAV_ITEMS.findIndex((item) => item.route === 'plan');
  assert.ok(dispatchIndex >= 0);
  assert.equal(planIndex, dispatchIndex + 1);
  const planItem = SHELL_NAV_ITEMS[planIndex]!;
  assert.equal(planItem.label, 'Plan');
  assert.equal(planItem.maturity, undefined);
});
