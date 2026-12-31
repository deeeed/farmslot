import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { NativeSessionClient } from './client.js';
import { setup, until } from './durability.test-support.js';
import type { HostIdentity } from './ipc.js';
import { NativeProcessTree } from './process-tree.js';
import { alive, readJson } from './storage.js';

/**
 * A real `ps` ahead of the system one on PATH. An armed full census dies by SIGKILL before it
 * answers, which is what a census timeout does to it on an overloaded machine.
 */
function loadedPs(t: TestContext) {
  const fixture = setup({ manualTurns: true });
  t.after(() => fixture.restore());
  const { cwd } = fixture;
  const ps = join(cwd, 'ps');
  writeFileSync(
    ps,
    `#!/bin/sh
[ "$1" = -axo ] || exec /bin/ps "$@"
[ -e '${cwd}/kill-all' ] && kill -9 $$
for armed in '${cwd}'/kill.$PPID.*.armed; do
  [ -e "$armed" ] && mv "$armed" "$armed-spent" && kill -9 $$
  break
done
echo $PPID >> '${cwd}/answered'
exec /bin/ps "$@"
`,
  );
  chmodSync(ps, 0o700);
  const answered = join(cwd, 'answered');
  let armed = 0;
  return {
    ...fixture,
    /** Kills the next `count` full censuses of one process. */
    kill(pid: number, count: number) {
      for (let left = count; left > 0; left--)
        writeFileSync(join(cwd, `kill.${pid}.${armed++}.armed`), '');
    },
    killAll: () => writeFileSync(join(cwd, 'kill-all'), ''),
    killed: (pid: number) =>
      readdirSync(cwd).filter((name) => name.startsWith(`kill.${pid}.`) && name.endsWith('-spent'))
        .length,
    answered: (pid: number) =>
      existsSync(answered)
        ? readFileSync(answered, 'utf8')
            .split('\n')
            .filter((line) => line === String(pid)).length
        : 0,
  };
}

async function hostWithTurn(t: TestContext) {
  const fixture = loadedPs(t);
  const client = new NativeSessionClient(fixture.root);
  const session = await client.create('owner', { runner: 'codex', cwd: fixture.cwd });
  await client.send('owner', session.id, 'turn', 'work');
  await until(() => existsSync(join(fixture.cwd, '.turn-ready')));
  const supervisor = readJson<HostIdentity>(join(fixture.root, 'host.json')).pid;
  return { fixture, client, session, supervisor, host: session.hostPid };
}

test('one killed census in the supervisor and the host keeps the host and its turn', async (t) => {
  const { fixture, client, session, supervisor, host } = await hostWithTurn(t);
  for (const pid of [supervisor, host]) fixture.kill(pid, 1);
  await until(() => [supervisor, host].every((pid) => fixture.killed(pid) === 1));
  const before = [supervisor, host].map(fixture.answered);
  await until(() =>
    [supervisor, host].every((pid, index) => fixture.answered(pid) > before[index]!),
  );
  assert.ok(alive(supervisor) && alive(host), 'a transient census spike stopped the host');
  await fixture.completeTurn();
  await until(async () => (await client.read('owner', session.id)).session.state === 'idle');
  await client.close('owner', session.id);
});

test('an answered census ends a run of misses', async (t) => {
  const fixture = loadedPs(t);
  const errors: Error[] = [];
  let observed = 0;
  const tree = await NativeProcessTree.create(process.pid, { gated: true });
  t.after(
    tree.observe(
      (error) => errors.push(error),
      () => observed++,
    ),
  );
  for (const answers of [1, 2]) {
    fixture.kill(process.pid, 1);
    await until(() => fixture.killed(process.pid) === answers && observed >= answers);
  }
  assert.deepEqual(errors, []);
});

test('a miss that a retired owner started does not count against the next owner', async (t) => {
  const fixture = loadedPs(t);
  const tree = await NativeProcessTree.create(process.pid, { gated: true });
  const errors: Error[] = [];
  fixture.kill(process.pid, 2);
  const retire = tree.observe((error) => errors.push(error));
  // The first owner leaves once its census is dead but before the killed scan is reported.
  while (fixture.killed(process.pid) < 1) await new Promise((resolve) => setImmediate(resolve));
  retire();
  let observed = 0;
  t.after(
    tree.observe(
      (error) => errors.push(error),
      () => observed++,
    ),
  );
  await until(() => observed > 0);
  assert.equal(fixture.killed(process.pid), 2);
  assert.deepEqual(errors, []);
});

const hostLog = (root: string) => readFileSync(join(root, 'host.log'), 'utf8');

test('a host survives censuses that keep being killed, and its own exit still fails closed', async (t) => {
  const { fixture, client, session, supervisor, host } = await hostWithTurn(t);
  const { root } = fixture;
  fixture.killAll();
  // Two misses in a row used to stop the host.
  await until(() =>
    [supervisor, host].every((pid) =>
      new RegExp(`\\(pid ${pid}\\) degraded: .*missed 2 in a row`).test(hostLog(root)),
    ),
  );
  assert.ok(alive(supervisor) && alive(host), 'missed censuses stopped a live host');
  await fixture.completeTurn();
  await until(async () => (await client.read('owner', session.id)).session.state === 'idle');
  // Its exit is noticed without a census. Cleanup cannot read one, so it claims nothing.
  process.kill(host, 'SIGKILL');
  await until(() => !alive(supervisor));
  assert.equal(readJson<{ state: string }>(join(root, 'cleanup.json')).state, 'unknown');
  await assert.rejects(client.list('owner'), /Native host unavailable/);
});

test('a host that exits after its census recovered has its runner confirmed stopped', async (t) => {
  const { fixture, session, supervisor, host } = await hostWithTurn(t);
  const { root } = fixture;
  fixture.kill(supervisor, 2);
  await until(() => hostLog(root).includes(`(pid ${supervisor}) recovered after 2 missed`));
  assert.ok(alive(host) && alive(session.processPid!));
  process.kill(host, 'SIGKILL');
  await until(() => !alive(supervisor));
  assert.equal(alive(session.processPid!), false);
  assert.equal(readJson<{ state: string }>(join(root, 'cleanup.json')).state, 'complete');
});

test('cleanup reads once more after a killed census, and only once', async (t) => {
  const fixture = loadedPs(t);
  const root = spawn(
    process.execPath,
    ['-e', 'setInterval(()=>{},1000)', join(fixture.cwd, 'codex')],
    {
      detached: true,
      stdio: 'ignore',
    },
  );
  const exited = once(root, 'exit');
  const unread = await NativeProcessTree.create(root.pid!);
  const tree = await NativeProcessTree.create(root.pid!);
  fixture.kill(process.pid, 2);
  await assert.rejects(unread.stop(), { signal: 'SIGKILL' });
  assert.ok(alive(root.pid!), 'an unread process was signalled');
  fixture.kill(process.pid, 1);
  await tree.stop();
  await exited;
  assert.equal(await tree.empty(), true);
});
