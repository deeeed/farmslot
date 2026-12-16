import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { cliInstallation } from './task.js';

const helper = fileURLToPath(new URL('../../../../scripts/lib/cli-snapshot.sh', import.meta.url));
const taskModule = (packageRoot: string) =>
  pathToFileURL(path.join(packageRoot, 'src/commands/task.ts')).href;

test('standalone CLI snapshots pass task pinning, prune old revisions and refuse the checkout', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-snapshot-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const checkout = path.join(root, 'checkout');
  for (const [file, text] of [
    ['yarn.lock', '# lock\n'],
    ['packages/cli/bin/farmslot.mjs', '#!/usr/bin/env node\n'],
    ['packages/cli/src/commands/task.ts', 'export {};\n'],
    ['packages/agent-runtime/bin/farmslot-agent.mjs', '#!/usr/bin/env node\n'],
  ] as const) {
    fs.mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
    fs.writeFileSync(path.join(checkout, file), text);
  }
  execFileSync('git', ['init', '-q', checkout]);
  // The focused install itself is out of scope here: this yarn reports a Yarn 4 and installs nothing.
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'yarn'), '#!/bin/sh\n[ "$1" != --version ] || echo 4.5.3\n', {
    mode: 0o755,
  });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const home = path.join(root, 'home');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        ...['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid'],
        ...['-c', 'commit.gpgsign=false', '-C', checkout],
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  const install = () => {
    git('add', '.');
    git('commit', '-qm', 'installed');
    execFileSync(
      'bash',
      ['-c', 'source "$1" && farmslot_cli_snapshot "$2" "$3"', '_', helper, checkout, home],
      { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root }, encoding: 'utf8' },
    );
    return git('rev-parse', 'HEAD');
  };
  // What older installs left: the snapshot the links name now, and one nothing names any more.
  const previous = 'b'.repeat(40);
  for (const old of [previous, 'c'.repeat(40)]) {
    fs.mkdirSync(path.join(home, 'code/cli', old), { recursive: true });
    fs.writeFileSync(path.join(home, 'code/cli', old, 'DEPLOYED-REVISION.json'), '{}');
  }
  fs.mkdirSync(path.join(home, 'code/bin'), { recursive: true });
  for (const [link, entry] of [
    ['farmslot', 'packages/cli/bin/farmslot.mjs'],
    ['farmslot-agent', 'packages/agent-runtime/bin/farmslot-agent.mjs'],
  ])
    fs.symlinkSync(path.join(home, 'code/cli', previous, entry), path.join(home, 'code/bin', link));
  const current = install();
  const snapshot = path.join(home, 'code/cli', current);
  assert.equal(
    fs.realpathSync(path.join(home, 'code/bin/farmslot')),
    path.join(snapshot, 'packages/cli/bin/farmslot.mjs'),
  );
  assert.equal(
    fs.realpathSync(path.join(home, 'code/bin/farmslot-agent')),
    path.join(snapshot, 'packages/agent-runtime/bin/farmslot-agent.mjs'),
  );
  // The previous target stays for rollback; the stale one is pruned and the lock released.
  assert.deepEqual(fs.readdirSync(path.join(home, 'code/cli')).sort(), [previous, current].sort());
  const installation = cliInstallation(taskModule(path.join(snapshot, 'packages/cli')));
  assert.equal(installation.distributionRoot, snapshot);
  assert.equal(installation.executable, path.join(snapshot, 'packages/cli/bin/farmslot.mjs'));

  for (const moduleUrl of [taskModule(path.join(checkout, 'packages/cli')), undefined]) {
    assert.throws(() => cliInstallation(moduleUrl), { code: 'TASK_INSTALL_UNSUPPORTED' });
  }
});
