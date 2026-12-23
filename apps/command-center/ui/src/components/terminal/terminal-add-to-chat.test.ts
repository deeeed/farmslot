import assert from 'node:assert/strict';
import test from 'node:test';

import type { NativeWorkerViewTarget } from '@farmslot/review-dispatch';

import { litBindings, litText } from '../../testing/lit-text.js';

import { renderTmuxToolbar, type TmuxToolbarContext } from './terminal-view-renderers.js';

const target = (contextId: string, readOnly: boolean): NativeWorkerViewTarget => ({
  runId: 'run',
  contextId,
  label: contextId,
  readOnly,
  binding: {
    sessionId: `session-${contextId}`,
    executionNodeId: 'macpro',
    ownerPrincipalId: 'owner',
    generation: 'generation',
    leaseId: 'lease',
    commandId: 'command',
  },
});
const recovering = target('recovering', false);
const tabs = [
  { key: 'live', label: 'rev-claude native', target: target('live', false) },
  { key: 'history', label: 'rev-claude native · History', target: target('history', true) },
  {
    key: 'recovering',
    label: 'rev-codex native',
    target: {
      ...recovering,
      binding: { ...recovering.binding, recovery: { fromGeneration: 'old', commandId: 'resume' } },
    },
  },
];
const toolbar = (
  selectMode: boolean,
  hasSelection: boolean,
  added: string[] = [],
  overrides: Partial<TmuxToolbarContext> = {},
) =>
  renderTmuxToolbar({
    isWorkerTarget: false,
    mode: 'pty',
    selectMode,
    windows: [],
    renaming: false,
    renameValue: '',
    setRenameValue: () => undefined,
    startRename: () => undefined,
    submitRename: () => undefined,
    cancelRename: () => undefined,
    toggleSelectMode: () => undefined,
    sendRawKeys: () => undefined,
    tmuxAction: () => undefined,
    nativeWorkers: tabs,
    hasSelection,
    addToChat: (tab) => added.push(tab.key),
    ...overrides,
  } satisfies TmuxToolbarContext);

test('a terminal offers its selection to each live native conversation, once text is selected', () => {
  const text = litText(toolbar(true, true));
  assert.equal(text.split('Add to rev-claude native').length - 1, 1, 'history tabs take no input');
  assert.doesNotMatch(text, /Add to rev-codex native/, 'a recovering conversation cannot send');
  // Present before anything is selected, so the toolbar does not shift when a selection starts.
  assert.deepEqual(litBindings(toolbar(false, false), '?disabled='), [true]);
  assert.deepEqual(litBindings(toolbar(true, false), '?disabled='), [true]);
  assert.deepEqual(litBindings(toolbar(true, true), '?disabled='), [false]);
  // Every other button in this toolbar is a no-op here, so clicking them all adds exactly once.
  const added: string[] = [];
  for (const click of litBindings(toolbar(true, true, added), '@click=')) (click as () => void)();
  assert.deepEqual(added, ['live']);
});

test('worker terminals show window tabs without slot actions and select the clicked index', () => {
  const windows = [
    { index: 1, name: 'shell', active: true },
    { index: 3, name: 'watch', active: false },
  ];
  const actions: unknown[] = [];
  const result = toolbar(false, false, [], {
    isWorkerTarget: true,
    windows,
    nativeWorkers: [],
    tmuxAction: (method, params) => {
      actions.push([method, params]);
    },
  });
  assert.match(litText(result), /class="tmux-windows"/);
  assert.doesNotMatch(litText(result), /Split horizontally|Kill pane/);
  assert.deepEqual(litBindings(result, 'aria-selected='), [true, false]);
  const stale = toolbar(false, false, [], {
    isWorkerTarget: true,
    windows,
    nativeWorkers: [],
    workerWindowsDisabled: true,
  });
  assert.deepEqual(litBindings(stale, '?disabled='), [true, true]);
  const select = litBindings(result, '@click=')[1];
  assert.ok(typeof select === 'function');
  select();
  assert.deepEqual(actions, [['tmux.selectWindow', { index: 3 }]]);
});
