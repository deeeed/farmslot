import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(
  new URL('../runner-validation/lib/fixture-teardown.mjs', import.meta.url),
);

test('a fixture teardown stops only the processes its homes recorded', async (t) => {
  const fixture = realpathSync(mkdtempSync(path.join(tmpdir(), 'teardown-')));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const home = path.join(fixture, 'home/native');
  mkdirSync(path.join(home, 'lock'), { recursive: true });
  mkdirSync(path.join(home, 'sessions'));
  const start = async (label) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', label], {
      detached: true,
      stdio: 'ignore',
    });
    t.after(() => child.kill('SIGKILL'));
    const ended = once(child, 'exit').then(([, signal]) => signal);
    await new Promise((resolve) => child.once('spawn', resolve));
    const identity = execFileSync('ps', ['-p', String(child.pid), '-o', 'lstart='], {
      encoding: 'utf8',
    }).trim();
    return { child, ended, record: { pid: child.pid, identity } };
  };
  const supervisor = await start('supervisor');
  const runner = await start('runner');
  const reader = await start(`${home}/host.log`);
  const neighbour = await start(`${fixture}-copy/notes`);
  const reused = await start('reused');
  writeFileSync(path.join(home, 'lock/owner.json'), JSON.stringify(supervisor.record));
  writeFileSync(
    path.join(home, 'worker.json'),
    JSON.stringify({ ...reused.record, identity: 'Thu Jan  1 00:00:00 1970' }),
  );
  writeFileSync(
    path.join(home, 'sessions/one.journal'),
    `${JSON.stringify({ processesAdded: [runner.record] })}\n{"processes":[{"pi`,
  );

  const run = spawnSync(process.execPath, [script, fixture, home], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(await supervisor.ended, 'SIGTERM');
  assert.equal(await runner.ended, 'SIGTERM');
  for (const { child } of [reader, neighbour, reused])
    assert.deepEqual([child.exitCode, child.signalCode], [null, null]);
  assert(!existsSync(fixture));
});
