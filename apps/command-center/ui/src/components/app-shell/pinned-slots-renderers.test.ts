import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { nothing } from 'lit';

import type { NativeSessionInfo, RunListRow } from '@farmslot/protocol';

import { colors, selectedItemDeclarations } from '../../styles/theme-tokens.js';
import { litText } from '../../testing/lit-text.js';
import type {
  PinnedNativeSessionPreference,
  PinnedRunPreference,
} from '../../utils/pinned-slots.js';
import { indexNativeSessions } from '../app-shell-nav-model.js';
import { renderAppShellStyles } from '../app-shell-styles.js';
import { runListStyles } from '../runs/run-list-styles.js';
import { workInventoryTableStyles } from '../shared/work-inventory-table-styles.js';

// Like Lit's guard: one cached render per pin, re-rendered only when a dependency changes.
const guardCache = new Map<unknown, { deps: unknown[]; result: unknown }>();
mock.module('lit/directives/guard.js', {
  namedExports: {
    guard: (deps: unknown[], render: () => unknown) => {
      const cached = guardCache.get(deps[0]);
      if (cached && cached.deps.every((dep, index) => Object.is(dep, deps[index]))) {
        return cached.result;
      }
      const result = render();
      guardCache.set(deps[0], { deps, result });
      return result;
    },
  },
});
mock.module('../../gateway-client.js', {
  namedExports: { gateway: { connectionState: 'connected' } },
});

const { pinnedAriaCurrent, renderPinnedNativeSessionShortcut, renderPinnedSlotShortcut } =
  await import('./pinned-slots-renderers.js');

const now = '2026-12-02T00:00:00.000Z';

function nativeSession(id: string, state: NativeSessionInfo['state']): NativeSessionInfo {
  return {
    id,
    generation: 'gen-1',
    hostPid: 100,
    runner: 'claude',
    nativeSessionId: `ns-${id}`,
    ownerPrincipalId: 'owner-1',
    executionNodeId: 'node-a',
    accountContextId: 'native-local:owner-1',
    cwd: '/tmp/workspace',
    executable: 'claude',
    version: '1.0.0',
    mode: 'default',
    accountMode: 'native',
    state,
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };
}

function pin(id: string): PinnedNativeSessionPreference {
  return { nativeSessionId: id, executionNodeId: 'node-a', createdAt: now, updatedAt: now };
}

const sessions = indexNativeSessions([
  nativeSession('sess-selected', 'running'),
  nativeSession('sess-waiting', 'waiting'),
]);
const host = {
  pinnedNativeSessionsByKey: sessions,
  pinnedCopilotSession: null,
  route: 'native' as const,
  nativeSessionParam: 'sess-selected',
  nativeNodeParam: 'node-a',
};

test('selected pinned workspace carries aria-current and the shared selection class; attention stays a status dot', () => {
  const selected = litText(renderPinnedNativeSessionShortcut(host, pin('sess-selected')));
  assert.match(selected, /class="fa-active-run active"/);
  assert.match(selected, /aria-current=page/);

  const waiting = litText(renderPinnedNativeSessionShortcut(host, pin('sess-waiting')));
  assert.match(waiting, /class="fa-active-run "/);
  assert.doesNotMatch(waiting, /aria-current=(page|true)/);
  assert.doesNotMatch(waiting, /needs-attention/);
  // Attention is the status dot and label in the meta row, never a border on the card.
  assert.match(waiting, /fa-active-run-worker-dot"><\/span>waiting/);
});

test('sidebar pins and Runs rows share one selection style that never uses status colors', () => {
  assert.match(selectedItemDeclarations, /box-shadow: inset 4px 0 0/);
  assert.doesNotMatch(selectedItemDeclarations, new RegExp(colors.statusWarn));
  const compact = (text: string) => text.replace(/\s+/g, ' ');
  const declarations = compact(selectedItemDeclarations).trim();
  const shellCss = compact(litText(renderAppShellStyles(true, 240)));
  assert.ok(shellCss.includes(declarations), 'sidebar .fa-active-run.active uses shared selection');
  assert.doesNotMatch(shellCss, /\.fa-active-run\.needs-attention/);
  // Runs rows are work-inventory rows: one rule, and the eval bar never covers selection.
  assert.ok(compact(workInventoryTableStyles.cssText).includes(declarations), 'inventory rows');
  assert.doesNotMatch(runListStyles.cssText, /\.run-card\.selected/);
  assert.match(runListStyles.cssText, /\.run-card\.eval-run:not\(\.selected\)/);
});

test('aria-current is page only when the pin links to the open route', () => {
  assert.equal(pinnedAriaCurrent(false, '#slot/a', 'slot'), nothing);
  assert.equal(pinnedAriaCurrent(true, '#slot/a', 'slot'), 'page');
  assert.equal(pinnedAriaCurrent(true, '#native?sessionId=s1', 'native'), 'page');
  // `#chat` is an alias of the native route.
  assert.equal(pinnedAriaCurrent(true, '#chat?sessionId=s1', 'native'), 'page');
  // Slot highlighted because its run detail is open: current item, not current page.
  assert.equal(pinnedAriaCurrent(true, '#slot/a', 'run'), 'true');
});

function run(overrides: Partial<RunListRow> = {}): RunListRow {
  return {
    id: 'run-1',
    familyId: 'family-1',
    lane: 'production',
    flowType: 'review-pr',
    status: 'done',
    project: 'farmslot',
    ticketOrPr: 'PR-1',
    slotId: null,
    branch: 'main',
    taskFile: null,
    steps: [],
    decisions: [],
    metrics: { nudgeCount: 0, runner: 'codex', model: 'gpt-5', durationMs: 0 },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function slotHost(route: 'run' | 'terminal', runs: RunListRow[]) {
  return {
    ...host,
    fleetSlots: [],
    runs,
    tmuxWorkers: [],
    route,
    slotParam: '',
    runParam: route === 'run' ? 'run-1' : '',
    terminalRunParam: route === 'terminal' ? 'run-1' : '',
  };
}

test('a guarded pin updates aria-current when the route changes but the pin data does not', () => {
  const runPin: PinnedRunPreference = { runId: 'run-1', createdAt: now, updatedAt: now };
  const runs = [run()];
  const render = (route: 'run' | 'terminal') =>
    litText(renderPinnedSlotShortcut(slotHost(route, runs), runPin));
  assert.match(render('run'), /aria-current=page/);
  // Same pin, same href, still selected: the run's terminal is open, so it is the current item.
  assert.match(render('terminal'), /aria-current=true/);
  assert.match(render('run'), /aria-current=page/);
});

test('a pinned run with an open decision says it needs attention next to its status', () => {
  const runPin: PinnedRunPreference = { runId: 'run-1', createdAt: now, updatedAt: now };
  const pending = run({
    decisions: [
      {
        id: 'dec-1',
        type: 'retrospective',
        title: 'Retrospective',
        description: 'Review the run',
        actions: [],
        createdAt: now,
      },
    ],
  });
  const text = litText(renderPinnedSlotShortcut(slotHost('run', [pending]), runPin));
  assert.match(text, /fa-active-run-worker-dot"><\/span>done · needs attention/);
  assert.match(text, /title=Run status: done · needs attention/);
});
