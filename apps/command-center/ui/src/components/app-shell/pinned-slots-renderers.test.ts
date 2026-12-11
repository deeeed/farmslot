import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

import { nothing } from 'lit';

import type { NativeSessionInfo } from '@farmslot/protocol';

import { colors, selectedItemDeclarations } from '../../styles/theme-tokens.js';
import { litText } from '../../testing/lit-text.js';
import type { PinnedNativeSessionPreference } from '../../utils/pinned-slots.js';
import { indexNativeSessions } from '../app-shell-nav-model.js';
import { renderAppShellStyles } from '../app-shell-styles.js';
import { runListStyles } from '../runs/run-list-styles.js';
import { workInventoryTableStyles } from '../shared/work-inventory-table-styles.js';

// Render the guarded template directly so the markup can be asserted.
mock.module('lit/directives/guard.js', {
  namedExports: { guard: (_deps: unknown, render: () => unknown) => render() },
});
mock.module('../../gateway-client.js', {
  namedExports: { gateway: { connectionState: 'connected' } },
});

const { pinnedAriaCurrent, renderPinnedNativeSessionShortcut } =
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
  // No browser location in tests, so the selected pin is the current item.
  assert.match(selected, /aria-current=true/);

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

test('aria-current is page only when the pin links to the open page', () => {
  assert.equal(pinnedAriaCurrent(false, '#slot/a', '#slot/a'), nothing);
  assert.equal(pinnedAriaCurrent(true, '#slot/a', '#slot/a'), 'page');
  assert.equal(
    pinnedAriaCurrent(true, '#native?sessionId=s1', '#native?sessionId=s1&executionNodeId=n'),
    'page',
  );
  // Slot highlighted because its run detail is open: current item, not current page.
  assert.equal(pinnedAriaCurrent(true, '#slot/a', '#run/r1'), 'true');
});
