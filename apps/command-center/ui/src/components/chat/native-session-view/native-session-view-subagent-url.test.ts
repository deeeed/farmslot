import assert from 'node:assert/strict';
import test from 'node:test';

import { createViewStateContext } from '@farmslot/protocol';

import {
  nativeSubagentHref,
  scopedSubagentSelectionField,
  standaloneSubagentScope,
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

test("a subagent's link opens it in its own session only", () => {
  const href = nativeSubagentHref({ id: 's 1', executionNodeId: 'node-a' }, 'gen:child&1');
  const { state } = page(href.slice('#native?'.length));
  const shown = (node: string, id: string) =>
    state.get(scopedSubagentSelectionField(standaloneSubagentScope(node, id)));
  assert.equal(shown('node-a', 's 1'), 'gen:child&1');
  assert.equal(shown('local', 's 1'), '');
  assert.equal(shown('node-a', 's 2'), '');
  const localHref = nativeSubagentHref({ id: 's1', executionNodeId: '' }, 'c1');
  assert.equal(
    new URLSearchParams(localHref.slice('#native?'.length)).get('executionNodeId'),
    'local',
  );
});
