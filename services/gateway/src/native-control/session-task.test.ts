import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { NativeSessionTaskStatus } from '@farmslot/protocol';

import {
  ensureSessionLinksRecord,
  sessionLinks,
  setSessionLinksDirForTests,
} from './session-links.js';
import { noteSessionTask } from './session-task.js';

const ref = { executionNodeId: 'local', sessionId: '33333333-3333-4333-8333-333333333333' };
const task = (checked: boolean[]): NativeSessionTaskStatus => ({
  source: 'inline',
  attachedAt: '2026-12-20T10:00:00.000Z',
  attachedGeneration: 'gen-1',
  steps: checked.map((done, index) => ({ step: index + 1, text: 'Step', checked: done })),
  criteria: [],
  observedAt: '2026-12-20T10:00:00.000Z',
});

test('a read that started earlier never replaces what a later one reported', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'session-task-progress-'));
  setSessionLinksDirForTests(dir);
  t.after(() => {
    setSessionLinksDirForTests(undefined);
    rmSync(dir, { recursive: true, force: true });
  });
  ensureSessionLinksRecord({
    id: ref.sessionId,
    executionNodeId: ref.executionNodeId,
    ownerPrincipalId: 'alice',
    name: 'Chat',
  });
  const completed = () => sessionLinks().store.get(ref)?.task?.completedSteps;

  noteSessionTask(ref, 'alice', task([true, true]), 2);
  noteSessionTask(ref, 'alice', task([true, false]), 1);
  assert.equal(completed(), 2);
  noteSessionTask(ref, 'alice', null, 1);
  assert.equal(completed(), 2, 'a read from before the attach does not remove the task');
  noteSessionTask(ref, 'bob', null, 3);
  assert.equal(completed(), 2, 'nor does another owner');
  noteSessionTask(ref, 'alice', null, 3);
  assert.equal(completed(), undefined);
});
