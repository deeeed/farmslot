import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Methods, type NativeSessionSubagentMetric } from '@farmslot/protocol';

import { litText } from '../../testing/lit-text.js';

import { NativeSubagentSwitcherView } from './native-subagent-switcher.js';
import { describeSubagentReadError } from './native-subagent-timeline.js';

function subagent(
  id: string,
  status: NativeSessionSubagentMetric['status'],
): NativeSessionSubagentMetric {
  return { id, label: id, status, startedAt: '2026-12-17T10:00:00.000Z' };
}

test('switcher bar counts running subagents and marks each chip running, failed or completed', () => {
  const view = new NativeSubagentSwitcherView();
  view.sessionState = 'running';
  view.subagents = [
    subagent('old-fail', 'failed'),
    subagent('done', 'completed'),
    subagent('live-a', 'running'),
    subagent('live-b', 'running'),
  ];
  const text = litText(view.render()).replace(/\s+/g, ' ');
  assert.match(
    text,
    /data-testid="native-subagent-switcher-count" data-running=true[^>]*>.*? 2 running/,
  );
  assert.deepEqual(
    [...text.matchAll(/data-subagent-id=(\S+) data-status=(\S+)/g)].map((m) => [m[1], m[2]]),
    [
      ['live-a', 'running'],
      ['live-b', 'running'],
      ['done', 'completed'],
      ['old-fail', 'failed'],
    ],
  );
  view.subagents = [subagent('old-fail', 'failed')];
  assert.match(
    litText(view.render()).replace(/\s+/g, ' '),
    /data-running=false[^>]*> None running/,
  );
});

test('subagent read on a node without the method names the node redeploy', () => {
  for (const raw of [
    'Unknown native session method',
    `Unknown method: ${Methods.NATIVE_SESSION_SUBAGENT_READ}`,
  ]) {
    const message = describeSubagentReadError(raw, 'macwork');
    assert.match(message, /farmslot node deploy macwork/);
    assert.doesNotMatch(message, /Unknown/);
  }
  assert.equal(describeSubagentReadError('Session not found', 'macwork'), 'Session not found');
});
