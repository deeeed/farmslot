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

test('the standalone CLI snapshot passes task pinning while its mutable checkout is refused', (t) => {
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
  const git = [
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=fixture@example.invalid',
    '-c',
    'commit.gpgsign=false',
  ];
  execFileSync('git', ['init', '-q', checkout]);
  execFileSync('git', [...git, '-C', checkout, 'add', '.']);
  execFileSync('git', [...git, '-C', checkout, 'commit', '-qm', 'fixture']);
  // The focused install is out of scope here: a recording yarn keeps the layout check fast.
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'yarn'),
    `#!/bin/sh\necho "$YARN_ENABLE_IMMUTABLE_INSTALLS $*" >> ${JSON.stringify(path.join(root, 'yarn.log'))}\n`,
    { mode: 0o755 },
  );
  const home = path.join(root, 'home');
  execFileSync(
    'bash',
    ['-c', 'source "$1" && farmslot_cli_snapshot "$2" "$3"', '_', helper, checkout, home],
    { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root }, encoding: 'utf8' },
  );

  const sha = execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  const snapshot = path.join(home, 'code/cli', sha);
  assert.equal(
    fs.realpathSync(path.join(home, 'code/bin/farmslot')),
    path.join(snapshot, 'packages/cli/bin/farmslot.mjs'),
  );
  assert.equal(
    fs.realpathSync(path.join(home, 'code/bin/farmslot-agent')),
    path.join(snapshot, 'packages/agent-runtime/bin/farmslot-agent.mjs'),
  );
  assert.deepEqual(fs.readFileSync(path.join(root, 'yarn.log'), 'utf8').trim().split('\n'), [
    '1 workspaces focus @farmslot/cli',
    ' workspace @farmslot/recipe-cli build',
  ]);
  const installation = cliInstallation(taskModule(path.join(snapshot, 'packages/cli')));
  assert.equal(installation.distributionRoot, snapshot);
  assert.equal(installation.executable, path.join(snapshot, 'packages/cli/bin/farmslot.mjs'));

  for (const moduleUrl of [taskModule(path.join(checkout, 'packages/cli')), undefined]) {
    assert.throws(() => cliInstallation(moduleUrl), { code: 'TASK_INSTALL_UNSUPPORTED' });
  }
});
