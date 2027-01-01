import assert from 'node:assert/strict';
import test from 'node:test';

import type { TmuxWorkerSummary } from '@farmslot/protocol';

import { tmuxPaneToOpen } from './workbench-tmux-pane.js';

const pane = (session: string, target: string): TmuxWorkerSummary => ({
  ref: { nodeId: 'mini', session, target },
  status: { label: 'zsh', source: 'tmux', confidence: 'low' },
});

test('a tmux row opens the pane it names, and never another one in its place', () => {
  const ref = { entity: 'terminal', executionNodeId: 'mini', tmuxSession: 'build' } as const;
  const workers = [pane('other', '%1'), pane('build', '%3'), pane('build', '%7')];
  assert.equal(tmuxPaneToOpen(ref, '%7', workers), workers[2]);
  assert.equal(tmuxPaneToOpen(ref, undefined, workers), workers[1], 'older gateways name no pane');
  assert.throws(() => tmuxPaneToOpen(ref, '%9', workers), /pane %9 has closed/);
  assert.throws(() => tmuxPaneToOpen(ref, '%7', workers.slice(0, 1)), /no longer running/);
});
