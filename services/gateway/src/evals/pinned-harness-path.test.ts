import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { withMachineEnv } from '../core/project-env.js';
import { wrapWorkerShellCommand } from '../runners/launch-command.js';
import { makeVars } from '../runners/test-fixtures.js';

import { withBlindTrialBoundary } from './blind-git.js';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pinned-harness-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tool = (directory: string, name = 'mm-harness') => {
    const file = path.join(root, directory, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '#!/bin/sh\n', { mode: 0o755 });
    return file;
  };
  const pinned = tool('provider 1/bin');
  const global = tool('npm-global/bin');
  mkdirSync(path.join(root, 'capsule/boundary/bin'), { recursive: true });
  mkdirSync(path.join(root, 'tmp'));
  symlinkSync(path.join(root, 'tmp'), path.join(root, 'capsule/boundary/tmp'));
  const shell = (command: string, env: NodeJS.ProcessEnv = {}) => {
    const result = spawnSync('/bin/sh', ['-c', command], {
      encoding: 'utf8',
      timeout: 4500,
      env: { PATH: `${path.dirname(global)}:/usr/bin:/bin`, HOME: root, ...env },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const blind = (command: string) =>
    withBlindTrialBoundary(command, {
      capsule: path.join(root, 'capsule'),
      baseSha: 'a'.repeat(40),
    });
  return { tool, pinned, global, shell, blind };
}

test('a bare mm-harness is the pinned one in blind and other terminal workers', (t) => {
  const { tool, pinned, global, shell, blind } = fixture(t);
  const machineEnv = { MM_HARNESS_BIN: pinned };
  const which = 'command -v mm-harness';
  assert.equal(shell(which), global, 'the earlier PATH entry wins without a pin');
  assert.equal(shell(withMachineEnv(which, { machineEnv })), pinned);
  assert.equal(shell(withMachineEnv(blind(which), { machineEnv })), pinned);
  // The project or pane may set it instead of the pool.
  assert.equal(shell(blind(which), machineEnv), pinned);

  // The capsule's stand-ins stay first.
  assert.match(shell(blind('echo "$PATH"'), machineEnv), /^[^:]*\/capsule\/boundary\/bin:/u);

  // A worker shell adds ~/.local/bin and the asdf shims itself, after the project's environment.
  const worker = (set: Record<string, string>) =>
    shell(
      wrapWorkerShellCommand(which, { vars: makeVars(), projectJson: { command_env: { set } } }),
    );
  const local = tool('.local/bin');
  tool('.asdf/shims');
  assert.equal(worker({}), local);
  assert.equal(worker(machineEnv), pinned, 'pinned by the project only');

  // A directory that also holds other tools could replace the project's own.
  const shared = { MM_HARNESS_BIN: tool('shared/bin') };
  tool('shared/bin', 'yarn');
  assert.equal(shell(withMachineEnv(which, { machineEnv: shared })), global);

  chmodSync(pinned, 0o644);
  assert.equal(shell(withMachineEnv(which, { machineEnv })), global, 'not executable');
  assert.equal(shell(blind(which), machineEnv), global, 'not executable');
});
