import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createTerminalRedraws,
  REDRAW_FALLBACK_MS,
  REDRAW_PENDING_MS,
  redrawWithRetry,
} from './terminal-redraw.js';

function fixture(t: test.TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setImmediate', 'Date'], now: 1_000_000 });
  const redrawn: string[] = [];
  const redraws = createTerminalRedraws<object>((key) => redrawn.push(key));
  return { redraws, redrawn, client: {}, tick: (ms: number) => t.mock.timers.tick(ms) };
}

test('a viewer that leaves before its redraw cancels it', (t) => {
  const { redraws, redrawn, client, tick } = fixture(t);
  redraws.expect(client, 'pty');
  redraws.cancel(client, 'pty');
  assert.equal(redraws.pendingCount(client), 0);
  tick(REDRAW_PENDING_MS);
  assert.deepEqual(redrawn, []);
});

test('a viewer that leaves after its resize, before the queued redraw runs, cancels it', (t) => {
  const { redraws, redrawn, client, tick } = fixture(t);
  redraws.expect(client, 'pty');
  redraws.afterResize(client, 'pty');
  redraws.cancel(client, 'pty');
  tick(REDRAW_PENDING_MS);
  assert.deepEqual(redrawn, []);
});

test('a disconnect drops every redraw the client still waits for', (t) => {
  const { redraws, redrawn, client, tick } = fixture(t);
  const other = {};
  redraws.expect(client, 'waiting');
  redraws.expect(client, 'queued');
  redraws.afterResize(client, 'queued');
  redraws.expect(other, 'waiting');
  redraws.cancelAll(client);
  assert.equal(redraws.pendingCount(client), 0);
  tick(REDRAW_PENDING_MS);
  assert.deepEqual(redrawn, ['waiting'], 'only the other client is redrawn');
});

test('a resize before the fallback redraws once, after its response', (t) => {
  const { redraws, redrawn, client, tick } = fixture(t);
  redraws.expect(client, 'pty');
  redraws.afterResize(client, 'pty');
  assert.deepEqual(redrawn, [], 'not before the resize response is sent');
  tick(0);
  assert.deepEqual(redrawn, ['pty']);
  tick(REDRAW_PENDING_MS);
  redraws.afterResize(client, 'pty');
  tick(0);
  assert.deepEqual(redrawn, ['pty'], 'the fallback and a later resize add nothing');
});

test('the fallback redraws; a late resize within the window redraws again; then it is dropped', (t) => {
  const { redraws, redrawn, client, tick } = fixture(t);
  redraws.expect(client, 'late');
  redraws.expect(client, 'never');
  tick(REDRAW_FALLBACK_MS);
  assert.deepEqual(redrawn, ['late', 'never']);
  redraws.afterResize(client, 'late');
  tick(0);
  assert.deepEqual(redrawn, ['late', 'never', 'late'], 'a client that sized late is repaired');
  assert.equal(redraws.pendingCount(client), 1, 'kept through its window for a late resize');
  tick(REDRAW_PENDING_MS);
  assert.equal(redraws.pendingCount(client), 0, 'dropped once its window ends');
  redraws.afterResize(client, 'never');
  tick(0);
  assert.deepEqual(redrawn, ['late', 'never', 'late'], 'the entry is gone once its window ends');
});

test('a failed redraw is tried again and reports only its last failure', async () => {
  let calls = 0;
  const failing = (times: number) => async () => {
    if (++calls <= times) throw new Error(`resize ${calls} failed`);
  };
  const wanted = () => true;
  await redrawWithRetry(failing(2), wanted, [0, 0]);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(redrawWithRetry(failing(9), wanted, [0, 0]), /resize 3 failed/);
  // The viewer left during the first try.
  calls = 0;
  await redrawWithRetry(failing(9), () => calls === 0, [0, 0]);
  assert.equal(calls, 1);
});
