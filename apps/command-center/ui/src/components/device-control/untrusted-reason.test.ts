import assert from 'node:assert/strict';
import test from 'node:test';

import { untrustedPictureKey, UntrustedReasonProbe } from './untrusted-reason.js';

test('each untrusted picture is asked about once, and a late answer about another is dropped', async () => {
  const answers: string[] = [];
  const asked: Array<(reason: string) => void> = [];
  const probe = new UntrustedReasonProbe((error) => answers.push(String(error)));
  const send = () =>
    new Promise((_, reject) => {
      asked.push(reject);
    });
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  probe.ask('session-1 1:0', send);
  probe.ask('session-1 1:0', send);
  assert.equal(asked.length, 1);
  // The picture is trusted now, and a finger may be down on it.
  probe.clear();
  asked[0]!('late');
  await settled();
  assert.deepEqual(answers, []);

  probe.ask('session-1 1:2', send);
  probe.ask('session-2 1:2', send);
  asked[2]!('current');
  asked[1]!('of the session before');
  await settled();
  assert.deepEqual(answers, ['current']);
});

test('a picture is asked about again after the session was handed on, or its geometry changed', () => {
  const key = (controlId: string, handoffEpoch: number, geometryGeneration: number) =>
    untrustedPictureKey(
      { controlId, target: { handoffEpoch } },
      { captureGeneration: 1, geometryGeneration },
    );
  assert.equal(key('c', 1, 0), key('c', 1, 0));
  const others = [key('c', 2, 0), key('c', 1, 1), key('d', 1, 0)];
  assert.ok(!others.includes(key('c', 1, 0)));
});
