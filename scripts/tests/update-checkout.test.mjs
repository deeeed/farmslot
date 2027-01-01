import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { installArguments, updateCheckout } from '../update-checkout.mjs';

async function fixture(t, checkoutName = 'checkout') {
  const dir = await mkdtemp(join(tmpdir(), 'checkout-update-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const remote = join(dir, 'remote.git');
  const publisher = join(dir, 'publisher');
  const root = join(dir, checkoutName);
  const git = (cwd, ...args) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
      { cwd, encoding: 'utf8', stdio: 'pipe' },
    ).trim();
  git(dir, 'init', '--bare', '--initial-branch=main', remote);
  git(dir, 'clone', remote, publisher);
  await writeFile(join(publisher, 'README.md'), 'before\n');
  await writeFile(join(publisher, 'package.json'), '{"version":"1.0.0"}\n');
  git(publisher, 'add', '.');
  git(publisher, 'commit', '-m', 'chore: initialize fixture');
  git(publisher, 'push', 'origin', 'main');
  git(dir, 'clone', remote, root);
  const localSha = git(root, 'rev-parse', 'HEAD');
  const publish = async (file = 'README.md', content = 'after\n') => {
    await mkdir(dirname(join(publisher, file)), { recursive: true });
    await writeFile(join(publisher, file), content);
    git(publisher, 'add', '.');
    git(publisher, 'commit', '-m', 'fix: advance fixture');
    git(publisher, 'push', 'origin', 'main');
    return git(publisher, 'rev-parse', 'HEAD');
  };
  const run = async (targetSha, deploy) => {
    const record = join(root, '.git/farmslot-checkout-update.json');
    await mkdir(`${record}.lock`);
    await writeFile(
      record,
      JSON.stringify({
        id: 'test',
        phase: 'running',
        localSha: git(root, 'rev-parse', 'HEAD'),
        targetSha,
        updatedAt: new Date().toISOString(),
      }),
    );
    await updateCheckout(root, record, deploy);
    return JSON.parse(await readFile(record, 'utf8'));
  };
  return { root, localSha, publish, run, git };
}

test('updates a clean checkout and leaves FETCH_HEAD alone', async (t) => {
  const f = await fixture(t);
  const target = await f.publish();
  await writeFile(join(f.root, '.git/FETCH_HEAD'), 'operator-owned fetch receipt\n');
  const result = await f.run(target);
  assert.equal(result.phase, 'complete');
  assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), target);
  assert.equal(await readFile(join(f.root, 'README.md'), 'utf8'), 'after\n');
  assert.equal(
    await readFile(join(f.root, '.git/FETCH_HEAD'), 'utf8'),
    'operator-owned fetch receipt\n',
  );
});
for (const kind of ['dirty', 'branch', 'diverged', 'stale-target', 'dependencies']) {
  test(`refuses ${kind} without changing the checkout`, async (t) => {
    // The dependency refusal quotes the checkout path into a command; an apostrophe must survive.
    const f = await fixture(t, kind === 'dependencies' ? "Arthur's checkout" : 'checkout');
    let target = await f.publish(
      kind === 'dependencies' ? 'package.json' : 'README.md',
      kind === 'dependencies' ? '{"dependencies":{"example":"1.0.0"}}' : 'after\n',
    );
    if (kind === 'dirty') await writeFile(join(f.root, 'local.txt'), 'keep this');
    if (kind === 'branch') f.git(f.root, 'checkout', '-b', 'feature');
    if (kind === 'diverged') {
      await writeFile(join(f.root, 'local.txt'), 'keep this');
      f.git(f.root, 'add', '.');
      f.git(f.root, 'commit', '-m', 'feat: local work');
    }
    if (kind === 'stale-target') target = f.localSha;
    const before = f.git(f.root, 'rev-parse', 'HEAD');
    const result = await f.run(target);
    assert.equal(result.phase, 'error');
    assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), before);
    if (kind === 'dirty')
      assert.equal(await readFile(join(f.root, 'local.txt'), 'utf8'), 'keep this');
    if (kind === 'dependencies') {
      const command = `cd '${dirname(f.root)}/Arthur'\\''s checkout' && git merge --ff-only --no-overwrite-ignore ${target.slice(0, 12)} && yarn install --immutable`;
      assert.ok(result.message.endsWith(command), result.message);
      // Run the suggested update as the operator would; the install is out of scope here.
      execFileSync('bash', ['-c', command.replace(/ && yarn install --immutable$/, '')], {
        cwd: tmpdir(),
        stdio: 'pipe',
      });
      assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), target);
    }
  });
}

test('a supervised gateway installs, builds and then restarts on the new commit', async (t) => {
  const f = await fixture(t);
  const target = await f.publish('package.json', '{"dependencies":{"example":"1.0.0"}}');
  const record = join(f.root, '.git/farmslot-checkout-update.json');
  const steps = [];
  const result = await f.run(target, {
    build: async (root, { install, progress }) => {
      await progress('Building…');
      steps.push(['build', install, f.git(root, 'rev-parse', 'HEAD')]);
    },
    restart: () => {
      // The supervisor may end the worker here, so the finished record has to be on disk.
      const { phase } = JSON.parse(readFileSync(record, 'utf8'));
      steps.push(['restart', phase, existsSync(`${record}.lock`)]);
      return true;
    },
  });
  assert.equal(result.phase, 'complete');
  assert.equal(result.gatewayRestartRequired, false);
  assert.deepEqual(steps, [
    ['build', true, target],
    ['restart', 'complete', false],
  ]);
});

test('a failed build restores the previous commit and never restarts', async (t) => {
  const f = await fixture(t);
  const target = await f.publish();
  const built = [];
  const result = await f.run(target, {
    build: async (root) => {
      const head = f.git(root, 'rev-parse', 'HEAD');
      built.push(head);
      if (head === target) throw new Error('compiler said no');
    },
    restart: () => assert.fail('restarted after a failed build'),
  });
  assert.equal(result.phase, 'error');
  assert.match(result.message, /previous version is restored.*\ncompiler said no$/);
  assert.deepEqual(built, [target, f.localSha]);
  assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), f.localSha);
  assert.equal(await readFile(join(f.root, 'README.md'), 'utf8'), 'before\n');
});

test('a failed build leaves a checkout that someone else switched meanwhile', async (t) => {
  const f = await fixture(t);
  const target = await f.publish();
  const result = await f.run(target, {
    build: async (root) => {
      f.git(root, 'checkout', '-b', 'feature');
      throw new Error('compiler said no');
    },
    restart: () => assert.fail('restarted after a failed build'),
  });
  assert.equal(result.phase, 'error');
  assert.match(result.message, /left as it is/);
  assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), target);
});

test('a restart that fails is reported on the finished update', async (t) => {
  const f = await fixture(t);
  const result = await f.run(await f.publish(), {
    build: async () => {},
    restart: () => Promise.reject(new Error('no bus')),
  });
  assert.equal(result.phase, 'complete');
  assert.equal(result.gatewayRestartRequired, true);
  assert.match(result.message, /Could not restart the gateway: no bus/);
});

test('a gateway-only install stays focused and a full one stays full', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'checkout-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'node_modules/.yarn-state.yml');
  await mkdir(dirname(state));
  await writeFile(state, '"@farmslot/gateway@workspace:services/gateway":\n');
  assert.deepEqual((await installArguments(root)).slice(0, 3), [
    'workspaces',
    'focus',
    '@farmslot/gateway',
  ]);
  await writeFile(state, '"@farmslot/mobile@workspace:apps/companion":\n');
  assert.deepEqual(await installArguments(root), ['install', '--immutable']);
});

test('version-only manifest changes do not require dependency installation', async (t) => {
  const f = await fixture(t);
  const target = await f.publish('package.json', '{"version":"1.0.1"}\n');
  assert.equal((await f.run(target)).phase, 'complete');
});

test('preserves ignored files when an incoming commit would overwrite them', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, '.git/info/exclude'), 'collision.txt\n');
  await writeFile(join(f.root, 'collision.txt'), 'private local content');
  const target = await f.publish('collision.txt', 'incoming content');
  assert.equal((await f.run(target)).phase, 'error');
  assert.equal(f.git(f.root, 'rev-parse', 'HEAD'), f.localSha);
  assert.equal(await readFile(join(f.root, 'collision.txt'), 'utf8'), 'private local content');
});

test('rebuild guidance distinguishes documentation from desktop shell code', async (t) => {
  const f = await fixture(t);
  const docs = await f.publish('apps/command-center-desktop/README.md', 'updated docs');
  assert.equal((await f.run(docs)).desktopRebuildRequired, false);
  const shell = await f.publish(
    'apps/command-center-desktop/src/example.mjs',
    'export const version = 2;',
  );
  assert.equal((await f.run(shell)).desktopRebuildRequired, true);
});
