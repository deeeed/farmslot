import assert from 'node:assert/strict';
import { test } from 'node:test';

import { nothing } from 'lit';

import { isSubagentTimelineLive } from '../chat/native-session-view/native-session-view-subagent-effects.js';

import { renderLiveSubagents, subagentElapsed } from './live-subagents.js';

test('a subagent clock shows whole seconds, and nothing it cannot know', () => {
  const at = '2026-12-25T10:00:00.000Z';
  const after = (ms: number) => subagentElapsed(at, Date.parse(at) + ms);
  assert.deepEqual([after(-5_000), after(900), after(12_700)], ['0s', '0s', '12s']);
  assert.equal(after(125_000), '2m 5s');
  assert.deepEqual([subagentElapsed(undefined, 0), subagentElapsed('soon', 0)], ['', '']);
});

test('a session without running subagents, or from an older host, adds nothing', () => {
  const session = { id: 's1', executionNodeId: 'local' };
  assert.equal(renderLiveSubagents(session, 'sessions'), nothing);
  assert.notEqual(renderLiveSubagents({ ...session, activeSubagentCount: 1 }, 'pinned'), nothing);
});

test('an evicted active subagent stays live until settled or the session ends', () => {
  const activeSubagents = [{ id: 'evicted-1', label: 'Evicted child' }];
  assert.equal(
    isSubagentTimelineLive('evicted-1', { state: 'running', activeSubagents }, null),
    true,
  );
  assert.equal(isSubagentTimelineLive('evicted-1', { state: 'idle', activeSubagents }, null), true);
  assert.equal(
    isSubagentTimelineLive('evicted-1', { state: 'closed', activeSubagents }, null),
    false,
  );
  assert.equal(isSubagentTimelineLive('evicted-1', { state: 'running' }, null), false);
});
