import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyNativeUserMessage } from '../../src/client-cache/native-message-origin.js';
import {
  formatNativeSessionWatchWake,
  type NativeSessionWatchSpec,
} from '../../src/rpc/native-session-watches.js';

const operator = { kind: 'operator', name: 'You', label: 'You' };

test('a message without a leading tag is the operator', () => {
  for (const text of [
    '',
    'Ship it',
    'The log says [from: worker-w2] twice',
    'Look:\n[from: worker-w2] PR is green',
    'Why did [watch:interval] fire?',
    '[from: ] no name',
    '[from: unclosed',
    '[from:\nworker]',
    '[watch: interval] not a tag',
    '[link](https://example.test)',
  ])
    assert.deepEqual(classifyNativeUserMessage(text), operator, JSON.stringify(text));
});

test('a relay names the session that sent it', () => {
  const sender = (text: string) => {
    const origin = classifyNativeUserMessage(text);
    assert.equal(origin.kind, 'worker', text);
    assert.equal(origin.label, `From ${origin.name}`);
    return origin.name;
  };
  assert.equal(sender('[from: worker] PR is green'), 'worker');
  assert.equal(sender('  [From: worker]\nPR is green'), 'worker');
  assert.equal(sender('[from: worker | waiting] worker is waiting on approval 1'), 'worker');
  assert.equal(sender('[from: api | web] both done'), 'api | web');
  assert.equal(sender('[from: fix [cli] paths] done'), 'fix [cli] paths');
  assert.equal(sender('[from: fix [[wiki links]]] see [1]'), 'fix [[wiki links]]');
  assert.equal(sender('[from: fix [cli] done'), 'fix [cli');
});

test('every wake the gateway formats is a watch', () => {
  const specs: NativeSessionWatchSpec[] = [
    { kind: 'run', runId: 'run-1', states: ['done'] },
    { kind: 'pr', repo: 'o/r', number: 8, on: ['merged'] },
    { kind: 'timer', fireAt: '2026-12-28T00:00:00.000Z' },
    { kind: 'interval', intervalMs: 60_000, maxTicks: 3 },
  ];
  for (const spec of specs) {
    const wake = formatNativeSessionWatchWake(
      { id: 'w1', spec, prompt: '[from: worker] quoted' },
      'fired',
    );
    const label = `Watch · ${spec.kind}`;
    assert.deepEqual(classifyNativeUserMessage(wake), { kind: 'watch', name: label, label });
  }
});
