import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type { CheckoutUpdateOperation } from '@farmslot/protocol';

import {
  admitDisruptiveStep,
  beginGatewayDrain,
  cancelGatewayDrain,
  isGatewayDraining,
} from '../core/gateway-drain.js';

import {
  readCheckoutUpdate,
  restartWhenDrained,
  watchCheckoutUpdateChanges,
} from './gateway-update.js';

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'core.hooksPath=/dev/null',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: 'pipe' },
  ).trim();
}

/** A checkout that has moved from `oldSha` to `headSha` by some route other than the update. */
function checkout(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'gateway-update-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-q', '--initial-branch=main');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'chore: before');
  const oldSha = git(root, 'rev-parse', 'HEAD');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'chore: after');
  const headSha = git(root, 'rev-parse', 'HEAD');
  const write = (operation: Partial<CheckoutUpdateOperation> & { restore?: object }) =>
    writeFileSync(
      path.join(root, '.git/farmslot-checkout-update.json'),
      JSON.stringify({
        id: 'op-1',
        targetSha: 'd9e09b8f',
        message: 'Fixture update message.',
        updatedAt: new Date().toISOString(),
        ...operation,
      }),
    );
  return { root, oldSha, headSha, write };
}

test('an error from before HEAD moved is no longer reported', async (t) => {
  const c = checkout(t);
  c.write({ phase: 'error', localSha: c.oldSha.slice(0, 8) });

  assert.equal(await readCheckoutUpdate(c.root), undefined);
});

test('an error is reported while HEAD is still the commit it refused to move', async (t) => {
  const c = checkout(t);
  c.write({ phase: 'error', localSha: c.headSha.slice(0, 8) });

  assert.equal((await readCheckoutUpdate(c.root))?.phase, 'error');
});

test('a running update is reported even though HEAD differs from its start', async (t) => {
  const c = checkout(t);
  c.write({ phase: 'running', localSha: c.oldSha.slice(0, 8), pid: process.pid });

  assert.equal((await readCheckoutUpdate(c.root))?.phase, 'running');
});

test('a completed update is reported only while HEAD is its target', async (t) => {
  const c = checkout(t);
  c.write({ phase: 'complete', localSha: c.oldSha, targetSha: c.headSha });
  assert.equal((await readCheckoutUpdate(c.root))?.phase, 'complete');

  c.write({ phase: 'complete', localSha: c.oldSha, targetSha: c.oldSha });
  assert.equal(await readCheckoutUpdate(c.root), undefined);
});

/** A pid that has already exited, as a crashed update worker's would be. */
const deadPid = () => spawnSync('true').pid;
const stale = () => new Date(Date.now() - 5 * 60_000).toISOString();

test('a dead worker from before HEAD moved is no longer reported', async (t) => {
  const c = checkout(t);
  c.write({ phase: 'running', localSha: c.oldSha, pid: deadPid(), updatedAt: stale() });

  assert.equal(await readCheckoutUpdate(c.root), undefined);
});

test('a dead worker is reported as stopped while HEAD is unchanged', async (t) => {
  const c = checkout(t);
  c.write({ phase: 'running', localSha: c.headSha, pid: deadPid(), updatedAt: stale() });

  const operation = await readCheckoutUpdate(c.root);
  assert.equal(operation?.phase, 'error');
  assert.match(operation?.message ?? '', /update worker stopped/);
});

test('a finished record is kept when HEAD cannot be read', async (t) => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'gateway-update-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // An unborn branch: the record path resolves, `rev-parse HEAD` fails.
  git(root, 'init', '-q', '--initial-branch=main');
  writeFileSync(
    path.join(root, '.git/farmslot-checkout-update.json'),
    JSON.stringify({
      id: 'op-1',
      phase: 'error',
      localSha: 'abc1234',
      targetSha: 'def5678',
      message: 'Fixture update message.',
      updatedAt: new Date().toISOString(),
    }),
  );

  assert.equal((await readCheckoutUpdate(root))?.phase, 'error');
});

test('a worker that died while building leaves the update available for a retry', async (t) => {
  const c = checkout(t);
  const running = {
    phase: 'running' as const,
    localSha: c.oldSha.slice(0, 8),
    pid: deadPid(),
    updatedAt: stale(),
    restore: { branch: 'main', previous: c.oldSha, target: c.headSha },
  };
  c.write(running);
  const operation = await readCheckoutUpdate(c.root);
  assert.equal(operation?.phase, 'error');
  assert.equal(git(c.root, 'rev-parse', 'HEAD'), c.oldSha);

  // A branch someone else switched to keeps its commits.
  git(c.root, 'checkout', '-q', '-b', 'feature', c.headSha);
  c.write(running);
  await readCheckoutUpdate(c.root);
  assert.equal(git(c.root, 'rev-parse', 'HEAD'), c.headSha);
});

test('a rollback that local edits block still ends the stopped update', async (t) => {
  const c = checkout(t);
  writeFileSync(path.join(c.root, 'file.txt'), 'committed\n');
  git(c.root, 'add', '.');
  git(c.root, 'commit', '-q', '-m', 'chore: target');
  const target = git(c.root, 'rev-parse', 'HEAD');
  writeFileSync(path.join(c.root, 'file.txt'), 'local edit\n');
  c.write({
    phase: 'running',
    localSha: c.headSha,
    targetSha: target,
    pid: deadPid(),
    updatedAt: stale(),
    restore: { branch: 'main', previous: c.headSha, target },
  });
  mkdirSync(path.join(c.root, '.git/farmslot-checkout-update.json.lock'));
  const operation = await readCheckoutUpdate(c.root);
  assert.equal(operation?.phase, 'error');
  assert.match(operation?.message ?? '', /Could not restore[^]*git reset --keep/);
  assert.equal(
    (await readCheckoutUpdate(c.root))?.phase,
    'error',
    'still reported when read again',
  );
  assert.equal(readFileSync(path.join(c.root, 'file.txt'), 'utf8'), 'local edit\n');
  assert.equal(existsSync(path.join(c.root, '.git/farmslot-checkout-update.json.lock')), false);
});

test('an update restarts only after the steps in flight finish', async (t) => {
  const c = checkout(t);
  t.after(() => cancelGatewayDrain());
  const step = { runId: 'run-1', step: 'dispatch', stillWanted: () => true };
  c.write({ phase: 'complete', localSha: c.oldSha, targetSha: c.headSha });

  const release = await admitDisruptiveStep(step);
  await restartWhenDrained(c.root, 300, () => assert.fail('exited with a step in flight'));
  assert.equal(isGatewayDraining(), false, 'a drain that ran out reopens admissions');
  const blocked = await readCheckoutUpdate(c.root);
  assert.equal(blocked?.gatewayRestartRequired, true);

  const taken = restartWhenDrained(c.root, 5000, () => assert.fail('exited on a hold it lost'));
  beginGatewayDrain({ holdId: 'operator' });
  await taken;
  assert.equal(isGatewayDraining(), true, 'the other hold stays');
  cancelGatewayDrain();

  let exited = false;
  const restarting = restartWhenDrained(c.root, 5000, () => (exited = true));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(exited, false);
  release?.();
  await restarting;
  assert.equal(exited, true);
  assert.match((await readCheckoutUpdate(c.root))?.message ?? '', /updated to/);
});

test('an update that failed before the merge is reported', async (t) => {
  const c = checkout(t);
  const restore = { branch: 'main', previous: c.headSha, target: 'd'.repeat(40) };
  c.write({ phase: 'error', localSha: c.headSha.slice(0, 8), restore });
  assert.equal((await readCheckoutUpdate(c.root))?.phase, 'error');
});

test('owning atomic operation and Git ref writes notify without viewer polling', async (t) => {
  const c = checkout(t);
  // Two missing files share the git directory, and the record is written as soon as the watch
  // resolves: chokidar's own watch for a missing path attached after `ready` (Linux never saw this
  // write) and its directory reads for both missing files shared one throttle.
  for (const name of ['farmslot-checkout-update.json', 'packed-refs'])
    assert.equal(existsSync(path.join(c.root, '.git', name)), false, `${name} starts missing`);
  const changes: string[] = [];
  const errors: unknown[] = [];
  const stop = await watchCheckoutUpdateChanges(
    (kind) => changes.push(kind),
    (error) => errors.push(error),
    c.root,
  );
  const until = async (kind: string) => {
    const deadline = Date.now() + 2000;
    while (!changes.includes(kind) && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert(changes.includes(kind), `The owning ${kind} write must notify`);
  };
  try {
    const file = path.join(c.root, '.git/farmslot-checkout-update.json');
    writeFileSync(
      `${file}.tmp`,
      JSON.stringify({
        id: 'op-watch',
        phase: 'running',
        localSha: c.headSha,
        targetSha: c.oldSha,
        pid: process.pid,
        message: 'Owned operation write',
        updatedAt: new Date().toISOString(),
      }),
    );
    renameSync(`${file}.tmp`, file);
    await until('operation');
    assert.equal((await readCheckoutUpdate(c.root))?.phase, 'running');
    changes.length = 0;
    git(c.root, 'update-ref', 'refs/heads/main', c.oldSha);
    await until('checkout');
    assert.deepEqual(errors, []);
  } finally {
    await stop();
  }
});
