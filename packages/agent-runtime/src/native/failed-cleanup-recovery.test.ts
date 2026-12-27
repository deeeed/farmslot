import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { setup, until } from './durability.test-support.js';
import { NativeSessionManager } from './manager.js';
import { alive, processGroupAlive } from './storage.js';

test('a session whose cleanup failed on an unreadable ps resumes in the same host once its processes are gone', async (t) => {
  const fixture = setup({ manualTurns: true });
  t.after(() => fixture.restore());
  const manager = new NativeSessionManager(fixture.root);
  const { cwd } = fixture;
  const started = await manager.create('owner', { runner: 'codex', cwd });
  const leader = started.processPid!;
  await manager.send('owner', started.id, 'turn', 'work');
  await until(() => existsSync(join(cwd, '.turn-ready')));
  const descendant = Number(readFileSync(join(cwd, 'descendant'), 'utf8'));
  const journal = join(fixture.root, `${started.id}.journal`);
  await until(() => readFileSync(journal, 'utf8').includes(`"pid":${descendant},`));

  // The fixture directory leads PATH, so this is the `ps` every census now runs.
  const ps = join(cwd, 'ps');
  writeFileSync(ps, '#!/bin/sh\nexit 2\n');
  chmodSync(ps, 0o700);
  const session = () => manager.list('owner').find(({ id }) => id === started.id)!;
  await until(() => session().state === 'failed');
  assert.equal(session().processStopped, false, 'a live process it cannot read is not stopped');
  assert.equal(alive(leader), true);
  unlinkSync(ps);

  const resume = () =>
    manager.create('owner', { runner: 'codex', cwd, resumeSessionId: started.nativeSessionId });
  const blocked = async (why: string) => {
    await assert.rejects(resume, /cleanup is unconfirmed; recovery is blocked/, why);
    assert.equal(session().processStopped, false, why);
  };
  await blocked('the leader is alive');
  process.kill(leader, 'SIGKILL');
  await until(() => !alive(leader));
  assert.equal(processGroupAlive(leader), true);
  await blocked('the group outlives its leader');
  process.kill(-leader, 'SIGKILL');
  await until(() => !processGroupAlive(leader));
  assert.equal(alive(descendant), true);
  await blocked('a detached child is alive');
  process.kill(descendant, 'SIGKILL');
  await until(() => !alive(descendant));

  const resumed = await resume();
  assert.equal(resumed.id, started.id);
  assert.notEqual(resumed.generation, started.generation);
  assert.equal(resumed.state, 'idle');
  const closed = manager
    .read('owner', started.id)
    .events.filter((event) => event.type === 'session.closed');
  assert.deepEqual(
    closed.map(({ data }) => [data?.processStopped, data?.processStopReason]),
    [
      [false, undefined],
      [true, 'process-missing'],
    ],
  );
  await manager.close('owner', started.id);
});
