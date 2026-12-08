import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { farmNodeCommand } from './farm-node.js';

const execFileAsync = promisify(execFile);

async function runSh(command: string, env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync('/bin/sh', ['-c', command], { env });
  return stdout.trim();
}

test('farmNodeCommand prefers configured FARMSLOT_NODE22_BIN over a broken asdf shim on PATH', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-farm-node-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const brokenShimDir = path.join(tmp, 'asdf-shims');
  const farmBinDir = path.join(tmp, 'node22-bin');
  await mkdir(brokenShimDir, { recursive: true });
  await mkdir(farmBinDir, { recursive: true });

  const brokenShim = path.join(brokenShimDir, 'node');
  await writeFile(
    brokenShim,
    '#!/bin/sh\necho "No version is set for command node" >&2\nexit 126\n',
  );
  await chmod(brokenShim, 0o755);

  const realNodeLink = path.join(farmBinDir, 'node');
  await symlink(process.execPath, realNodeLink);

  const cmd = farmNodeCommand(`-e 'process.stdout.write("ok-from-farm-node")'`, {
    machineEnv: { FARMSLOT_NODE22_BIN: farmBinDir },
  });
  const out = await runSh(cmd, {
    PATH: `${brokenShimDir}:/usr/bin:/bin`,
  });
  assert.equal(out, 'ok-from-farm-node');
});

test('farmNodeCommand falls back to runtime FARMSLOT_NODE22_BIN and FARMSLOT_NODE_BIN before PATH', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'farmslot-farm-node-env-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const brokenShimDir = path.join(tmp, 'asdf-shims');
  const runtimeBinDir = path.join(tmp, 'runtime-node22');
  await mkdir(brokenShimDir, { recursive: true });
  await mkdir(runtimeBinDir, { recursive: true });

  const brokenShim = path.join(brokenShimDir, 'node');
  await writeFile(brokenShim, '#!/bin/sh\necho "asdf shim failed" >&2\nexit 126\n');
  await chmod(brokenShim, 0o755);
  await symlink(process.execPath, path.join(runtimeBinDir, 'node'));

  const cmd = farmNodeCommand(`-e 'process.stdout.write(process.version)'`);

  const fromEnv22 = await runSh(cmd, {
    PATH: `${brokenShimDir}:/usr/bin:/bin`,
    FARMSLOT_NODE22_BIN: runtimeBinDir,
  });
  assert.equal(fromEnv22, process.version);

  const fromDaemonNode = await runSh(cmd, {
    PATH: `${brokenShimDir}:/usr/bin:/bin`,
    FARMSLOT_NODE_BIN: process.execPath,
  });
  assert.equal(fromDaemonNode, process.version);
});

test('farmNodeCommand groups into a single compound command for && chaining', async () => {
  const cmd = farmNodeCommand(`-e 'process.stdout.write("ran")'`);
  const env = { PATH: '/usr/bin:/bin', FARMSLOT_NODE_BIN: process.execPath };

  const skipped = await runSh(`false && ${cmd} || printf skipped`, env);
  assert.equal(skipped, 'skipped');

  const executed = await runSh(`true && ${cmd}`, env);
  assert.equal(executed, 'ran');
});
