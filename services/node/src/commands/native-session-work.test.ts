import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { NativeSessionClient } from '@farmslot/agent-runtime/native';
import {
  createWorkUnit,
  putWorkUnit,
  resolveWorkRoot,
} from '@farmslot/agent-runtime/observable-work';
import type {
  NativeSessionInfo,
  NativeSessionListResult,
  NativeSessionWorkReadResult,
} from '@farmslot/protocol';

import { NativeNodeSessions } from './native-session.js';

test('the node tells the gateway when a live chat moves its unit, and lists the new progress', async (t) => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'node-session-work-')));
  // An inherited explicit root would win over the state directory and receive these units.
  const { XDG_STATE_HOME, OBSERVABLE_WORK_ROOT } = process.env;
  process.env.XDG_STATE_HOME = path.join(base, 'state');
  delete process.env.OBSERVABLE_WORK_ROOT;
  const cwd = path.join(base, 'repo');
  mkdirSync(cwd);
  execFileSync('git', ['init', '-q'], { cwd });
  const session: NativeSessionInfo = {
    id: '11111111-1111-4111-8111-111111111111',
    generation: 'gen-1',
    hostPid: 1,
    runner: 'claude',
    nativeSessionId: 'conversation',
    ownerPrincipalId: 'owner',
    executionNodeId: 'node-a',
    accountContextId: 'ambient',
    cwd,
    executable: 'claude',
    version: '1',
    mode: 'default',
    accountMode: 'native',
    state: 'running',
    capabilities: {
      modes: ['default'],
      streaming: true,
      tools: true,
      approvals: true,
      questions: true,
      interrupt: true,
      resume: true,
    },
  };
  // The detached host is not under test: its inventory is this one live chat.
  t.mock.method(NativeSessionClient.prototype, 'list', async () => [session]);
  t.mock.method(NativeSessionClient.prototype, 'read', async () => ({ session, events: [] }));
  const service = new NativeNodeSessions('node-a', 'owner', path.join(base, 'native'));
  t.after(() => {
    service.dispose();
    if (XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = XDG_STATE_HOME;
    if (OBSERVABLE_WORK_ROOT !== undefined) process.env.OBSERVABLE_WORK_ROOT = OBSERVABLE_WORK_ROOT;
    rmSync(base, { recursive: true, force: true });
  });

  const waiting: (() => void)[] = [];
  let revision = 0;
  await service.startObservation(({ event, payload }) => {
    if (event !== 'node.native.observation' || !payload.changed?.includes('native-session')) return;
    if (payload.ready && payload.revision > revision) {
      revision = payload.revision;
      waiting.splice(0).forEach((resolve) => resolve());
    }
  });
  const changed = () => new Promise<void>((resolve) => waiting.push(resolve));
  const listed = async () => {
    const { sessions } = (await service.route({
      owner: 'owner',
      method: 'native.session.list',
      params: {},
    })) as NativeSessionListResult;
    assert.equal(sessions.length, 1);
    return sessions[0]?.observableWork;
  };

  assert.equal(await listed(), undefined);
  const { path: root } = resolveWorkRoot({ cwd });
  assert.ok(root.startsWith(path.join(base, 'state')));
  let moved = changed();
  const unit = createWorkUnit(
    {
      producer: 'org.example.agent',
      title: 'Lane task',
      state: 'running',
      plan: { total: 2, done: 0 },
    },
    { root },
  );
  await moved;
  assert.equal((await listed())?.done, 0);

  moved = changed();
  putWorkUnit(unit.id, unit.seq, { plan: { total: 2, done: 1, current: 'Second' } }, { root });
  await moved;
  assert.equal((await listed())?.currentStep, 'Second');

  assert.equal((await listed())?.steps, undefined, 'a unit with counts alone has no steps');

  moved = changed();
  const steps = [
    { id: 's1', title: 'First', status: 'done' },
    { id: 's2', title: 'Second', status: 'in_progress' },
  ];
  putWorkUnit(unit.id, unit.seq + 1, { steps }, { root });
  const written = readFileSync(path.join(root, unit.id, 'work.json'));
  await moved;
  assert.deepEqual((await listed())?.steps, steps);
  assert.deepEqual(readFileSync(path.join(root, unit.id, 'work.json')), written, 'only read');

  // The detail of the same unit, read by the node that owns the worktree.
  const { work } = (await service.route({
    owner: 'owner',
    method: 'native.session.work.read',
    params: { sessionId: session.id, executionNodeId: 'node-a', revision: 'r1' },
  })) as NativeSessionWorkReadResult;
  assert.equal(work?.summary.id, unit.id);
  assert.deepEqual(
    work?.steps.map(({ title, status }) => `${title}:${status}`),
    ['First:done', 'Second:in_progress'],
  );
  assert.deepEqual(readFileSync(path.join(root, unit.id, 'work.json')), written, 'only read');

  // A broken unit costs its own summary, never the chat's row.
  const file = path.join(root, unit.id, 'work.json');
  moved = changed();
  writeFileSync(file, readFileSync(file).subarray(0, 20));
  await moved;
  assert.equal(await listed(), undefined);
});
