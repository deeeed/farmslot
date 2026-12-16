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

test('farmslot update rebuilds the task CLI snapshot at the updated revision', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'update-snapshot-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      [
        ...['-c', 'user.name=T', '-c', 'user.email=t@e.invalid', '-c', 'commit.gpgsign=false'],
        ...['-C', cwd, ...args],
      ],
      { encoding: 'utf8' },
    ).trim();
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
  const ws = workspaceAt(path.join(root, 'workspace'));
  fs.mkdirSync(ws.root);
  execFileSync('git', ['clone', '--quiet', source, ws.farmslotDir]);
  // The revision the update moves the clone to.
  write('revision', '2');
  git(source, 'add', '.');
  git(source, 'commit', '--quiet', '-m', 'updated');
  const updated = git(source, 'rev-parse', 'HEAD');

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
  const saved = { PATH: process.env.PATH, FARMSLOT_POOL_DIR: process.env.FARMSLOT_POOL_DIR };
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  delete process.env.FARMSLOT_POOL_DIR;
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
  const snapshot = path.join(home, 'code/cli', updated);
  assert.equal(
    fs.realpathSync(path.join(home, 'code/bin/farmslot')),
    path.join(snapshot, 'packages/cli/bin/farmslot.mjs'),
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(snapshot, 'DEPLOYED-REVISION.json'), 'utf8')).sha,
    updated,
  );
  assert.ok(steps.includes('task CLI snapshot refreshed'));
});
