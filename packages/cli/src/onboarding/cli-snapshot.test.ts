import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { fakeLaunchd } from '../gateway-service.test-support.js';

import { farmslotUpdate } from './update.js';
import { workspaceAt } from './workspace.js';

const repo = fileURLToPath(new URL('../../../../', import.meta.url));

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    'git',
    [
      ...['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', '-c', 'commit.gpgsign=false'],
      ...['-C', cwd, ...args],
    ],
    { encoding: 'utf8' },
  ).trim();

/** One source repository for the file: the installed revision and the one an update moves to. */
const shared = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'update-snapshot-source-')));
test.after(() => fs.rmSync(shared, { recursive: true, force: true }));
const source = path.join(shared, 'source');
const write = (relative: string, content: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(source, relative)), { recursive: true });
  fs.writeFileSync(path.join(source, relative), content);
};
execFileSync('git', ['init', '--quiet', '--initial-branch=main', source]);
for (const relative of ['scripts/lib/cli-snapshot.sh', 'scripts/lib/node-cli-refresh.sh'])
  write(relative, fs.readFileSync(path.join(repo, relative)));
write('scripts/build-dist-atomic.mjs', '');
write('yarn.lock', '# lock\n');
write('packages/cli/bin/farmslot.mjs', '#!/usr/bin/env node\n');
write('packages/agent-runtime/bin/farmslot-agent.mjs', '#!/usr/bin/env node\n');
git(source, 'add', '.');
git(source, 'commit', '--quiet', '-m', 'installed');
const installed = git(source, 'rev-parse', 'HEAD');
write('revision', '2');
git(source, 'add', '.');
git(source, 'commit', '--quiet', '-m', 'updated');
const updated = git(source, 'rev-parse', 'HEAD');

/** Runs `farmslot update` on a real installer clone whose saved home is `<root>/home`; an
 * explicit FARMSLOT_HOME, when given, names another instance home. */
async function updateInstall(t: test.TestContext, explicitHome?: string) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'update-snapshot-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ws = workspaceAt(path.join(root, 'workspace'));
  fs.mkdirSync(ws.root);
  execFileSync('git', ['clone', '--quiet', source, ws.farmslotDir]);
  git(ws.farmslotDir, 'reset', '--quiet', '--hard', installed);

  const home = path.join(root, 'home');
  const poolFile = path.join(home, 'pool', 'm.json');
  fs.mkdirSync(path.dirname(poolFile), { recursive: true });
  fs.writeFileSync(
    poolFile,
    JSON.stringify({ machine: 'm', host: 'localhost', ssh_user: 't', slots: [] }),
  );
  fs.writeFileSync(
    ws.statePath,
    JSON.stringify({
      schema_version: 1,
      source: { mode: 'local', path: source },
      machine: 'm',
      pool_file: poolFile,
      home_dir: home,
      packs: {},
      pool_migrations: { applied: [] },
    }),
  );
  // Builds are out of scope: this yarn reports a Yarn 4 and installs nothing.
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'yarn'), '#!/bin/sh\n[ "$1" != --version ] || echo 4.5.3\n', {
    mode: 0o755,
  });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const saved = {
    PATH: process.env.PATH,
    FARMSLOT_POOL_DIR: process.env.FARMSLOT_POOL_DIR,
    FARMSLOT_HOME: process.env.FARMSLOT_HOME,
  };
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  delete process.env.FARMSLOT_POOL_DIR;
  if (explicitHome) process.env.FARMSLOT_HOME = path.join(root, explicitHome);
  else delete process.env.FARMSLOT_HOME;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const steps: string[] = [];
  await farmslotUpdate(
    ws,
    { step: (label) => steps.push(label), info: () => {}, childOutputToStderr: true },
    fakeLaunchd(t, 'linux').host,
  );
  return { root, home, updated, steps };
}

/** The selected home holds a snapshot of the updated revision, linked from its code/bin. */
function assertSnapshot(home: string, updated: string) {
  const snapshot = path.join(home, 'code/cli', updated);
  assert.equal(
    fs.realpathSync(path.join(home, 'code/bin/farmslot')),
    path.join(snapshot, 'packages/cli/bin/farmslot.mjs'),
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(snapshot, 'DEPLOYED-REVISION.json'), 'utf8')).sha,
    updated,
  );
}

// An updater that already has this hook. The first upgrade from a pre-snapshot install runs the
// installed updater, which has none: re-run install.sh, or run farmslot update twice.
test('an already-updated farmslot update refreshes the task CLI snapshot in its saved home', async (t) => {
  const { home, updated, steps } = await updateInstall(t);
  assertSnapshot(home, updated);
  assert.ok(steps.includes('task CLI snapshot refreshed'));
});

test('farmslot update refreshes the snapshot of an explicit FARMSLOT_HOME, not the saved one', async (t) => {
  const { root, home, updated } = await updateInstall(t, 'other');
  assertSnapshot(path.join(root, 'other'), updated);
  assert.ok(!fs.existsSync(path.join(home, 'code')));
});
