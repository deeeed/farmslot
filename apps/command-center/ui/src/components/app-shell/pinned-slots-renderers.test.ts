import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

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

const { renderPinnedNativeSessionShortcut } = await import('./pinned-slots-renderers.js');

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

test('selected pinned workspace carries aria-current and the shared selection class; attention is a dot', () => {
  const selected = litText(renderPinnedNativeSessionShortcut(host, pin('sess-selected')));
  assert.match(selected, /class="fa-active-run active"/);
  assert.match(selected, /aria-current=page/);
  assert.doesNotMatch(selected, /fa-active-run-attention/);

  const waiting = litText(renderPinnedNativeSessionShortcut(host, pin('sess-waiting')));
  assert.match(waiting, /class="fa-active-run "/);
  assert.doesNotMatch(waiting, /aria-current=page/);
  assert.doesNotMatch(waiting, /needs-attention/);
  assert.match(waiting, /class="fa-active-run-attention"[^>]*aria-label="Needs attention"/);
});

test('sidebar pins and Runs rows share one selection style that never uses status colors', () => {
  assert.match(selectedItemDeclarations, /box-shadow: inset 4px 0 0/);
  assert.doesNotMatch(selectedItemDeclarations, new RegExp(colors.statusWarn));
  const compact = (text: string) => text.replace(/\s+/g, ' ');
  const declarations = compact(selectedItemDeclarations).trim();
  const shellCss = compact(litText(renderAppShellStyles(true, 240)));
  assert.ok(shellCss.includes(declarations), 'sidebar .fa-active-run.active uses shared selection');
  assert.doesNotMatch(shellCss, /\.fa-active-run\.needs-attention/);
  assert.ok(compact(runListStyles.cssText).includes(declarations), 'Runs .run-card.selected');
  assert.ok(compact(workInventoryTableStyles.cssText).includes(declarations), 'inventory rows');
});
