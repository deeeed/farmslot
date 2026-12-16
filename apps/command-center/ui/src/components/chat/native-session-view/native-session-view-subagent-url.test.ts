import assert from 'node:assert/strict';
import test from 'node:test';

import { createViewStateContext } from '@farmslot/protocol';

import {
  routedSessionParams,
  scopedSubagentSelectionField,
  switchWorkerAttempt,
  workerSessionField,
} from './native-session-view-subagent-url.js';

/** A page address with a browser-like history stack: push, replace and Back. */
function page(query: string) {
  const entries = [query];
  let index = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const state = createViewStateContext({
    read: () => new URLSearchParams(entries[index]),
    write(params, mode) {
      if (mode === 'push') {
        entries.splice(index + 1);
        entries.push(params.toString());
        index += 1;
      } else entries[index] = params.toString();
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return {
    state,
    entries,
    get query() {
      return entries[index];
    },
    back() {
      index -= 1;
      notify();
    },
  };
}

test('switching worker attempts opens each on its Parent while Back keeps the last child', () => {
  const p = page('runId=r');
  const child = (attempt: string) => p.state.get(scopedSubagentSelectionField(attempt));
  switchWorkerAttempt(p.state, 'A');
  p.state.set(scopedSubagentSelectionField('A'), 'c1');
  assert.equal(p.query, 'runId=r&workerSession=A&subagent=c1&subagentScope=A');
  const before = p.entries.length;
  switchWorkerAttempt(p.state, 'B');
  assert.equal(p.entries.length, before + 1, 'one history entry per explicit switch');
  assert.equal(p.query, 'runId=r&workerSession=B');
  assert.equal(child('B'), '');
  assert.equal(p.entries.at(-2), 'runId=r&workerSession=A&subagent=c1&subagentScope=A');
  switchWorkerAttempt(p.state, 'A');
  assert.equal(p.query, 'runId=r&workerSession=A');
  assert.equal(child('A'), '', 'choosing attempt A again opens on its Parent');
  p.back();
  assert.equal(p.query, 'runId=r&workerSession=B');
  p.back();
  assert.equal(p.state.get(workerSessionField), 'A');
  assert.equal(child('A'), 'c1', 'Back reopens attempt A on its child');
});

test('a routed standalone session switch drops the previous subagent selection', () => {
  const current = new URLSearchParams(
    'sessionId=s1&executionNodeId=local&subagent=c1&subagentScope=local%3As1&messages=4',
  );
  assert.equal(
    routedSessionParams(current, 's2', 'local', 'local').toString(),
    'sessionId=s2&executionNodeId=local&messages=4',
  );
  assert.equal(
    routedSessionParams(current, 's1', 'other-node', 'local').get('subagent'),
    null,
    'the same id on another node is another session',
  );
  assert.equal(
    routedSessionParams(current, '', 'local', 'local').toString(),
    'executionNodeId=local&messages=4',
  );
  // Re-selecting the same session keeps its subagent.
  assert.equal(routedSessionParams(current, 's1', 'local', 'local').get('subagent'), 'c1');
});
