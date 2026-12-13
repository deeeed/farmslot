import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import '../core/private-cache.test-support.js';

import {
  RUNNER_OBSERVABILITY_SOURCE_FILES,
  verifySupportBundle,
} from '../../../../scripts/lib/runner-observability-bundle.mjs';
import { runnerRuntimeDir } from '../../../../scripts/lib/runner-runtime.cjs';

import {
  buildPiAuthCheckCommand,
  buildPiModelCatalogCommand,
  buildRunnerObservabilityInstallCommand,
  PINNED_RUNNER_OBSERVABILITY_FILES,
  pinnedRunnerObservabilityRoot,
  RUNNER_OBSERVABILITY_BUNDLE_HASH,
  runnerObservabilitySource,
} from './runner-observability.js';
import { makeVars } from './test-fixtures.js';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const local = makeVars();
const remote = makeVars({ host: 'remote-fixture-host.local', machine: 'remote-fixture-host' });

test('only a local slot reading the gateway checkout is sent to the pinned copy', () => {
  assert.equal(runnerObservabilitySource(local, checkout), pinnedRunnerObservabilityRoot());
  assert.equal(runnerObservabilitySource(remote, checkout), checkout);
  assert.equal(runnerObservabilitySource(local, '/elsewhere/support'), '/elsewhere/support');
});

const verifyCopy = (root: string) =>
  verifySupportBundle(root, RUNNER_OBSERVABILITY_BUNDLE_HASH, RUNNER_OBSERVABILITY_SOURCE_FILES);

test('a copy that lost or changed a file is repaired on next use, leaving its other files alone', async () => {
  const root = pinnedRunnerObservabilityRoot();
  assert.equal(path.basename(root), RUNNER_OBSERVABILITY_BUNDLE_HASH);
  await verifyCopy(root);
  const installer = path.join(root, 'scripts/install-runner-observability.mjs');
  const untouched = path.join(root, 'scripts/lib/runner-runtime.cjs');
  const { ino } = statSync(untouched);

  rmSync(installer);
  assert.equal(pinnedRunnerObservabilityRoot(), root);
  await verifyCopy(root);

  writeFileSync(installer, 'tampered');
  chmodSync(installer, 0o600);
  pinnedRunnerObservabilityRoot();
  await verifyCopy(root);
  // A reader of the copy never loses a valid file to a repair.
  assert.equal(statSync(untouched).ino, ino);
});

test('a Pi catalog refresh checks the copy once, and reads no unchanged file again', (t) => {
  const root = pinnedRunnerObservabilityRoot();
  const stat = t.mock.method(fs, 'statSync');
  const read = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const inCopy = (call: { arguments: unknown[] }) =>
    String(call.arguments[0]).includes(`/${RUNNER_OBSERVABILITY_BUNDLE_HASH}/`);
  const command = buildPiModelCatalogCommand(makeVars({ remoteRepo: checkout }), 'pi');
  assert.ok(command.includes(root));
  assert.equal(stat.mock.calls.filter(inCopy).length, PINNED_RUNNER_OBSERVABILITY_FILES.length);
  assert.equal(read.mock.calls.filter(inCopy).length, 0);
});

test('processes racing on a cold cache all end with a complete copy', async () => {
  const cache = mkdtempSync(path.join(os.tmpdir(), 'pinned-observability-race-'));
  const module = new URL('./pinned-runner-observability.ts', import.meta.url).href;
  const input = JSON.stringify([
    RUNNER_OBSERVABILITY_BUNDLE_HASH,
    PINNED_RUNNER_OBSERVABILITY_FILES,
    cache,
  ]);
  // Each loads the module first, then waits for its input: all of them start writing together.
  const writers = Array.from({ length: 4 }, () =>
    spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `import { text } from 'node:stream/consumers';
         const { pinSupportFiles } = await import(${JSON.stringify(module)});
         console.log('ready');
         pinSupportFiles(...JSON.parse(await text(process.stdin)));`,
      ],
      { stdio: ['pipe', 'pipe', 'inherit'] },
    ),
  );
  // Rejects with the spawn error of a writer that never ran.
  const exits = writers.map((writer) => once(writer, 'exit'));
  // Covers a writer that hangs: killing it settles its exit, so every wait below ends.
  const killAll = () => writers.forEach((writer) => writer.kill('SIGKILL'));
  const hangGuard = setTimeout(killAll, 30_000);
  try {
    await Promise.all(
      writers.map(async (writer, index) => {
        // Without a pid there is no stdout to wait on.
        if (writer.pid === undefined) return exits[index];
        return Promise.race([
          once(writer.stdout, 'data'),
          exits[index].then(([code, signal]) => {
            throw new Error(`Writer ${index} exited before it was ready: ${code ?? signal}`);
          }),
        ]);
      }),
    );
    for (const writer of writers) writer.stdin.end(input);
    assert.deepEqual(
      (await Promise.all(exits)).map(([code]) => code),
      [0, 0, 0, 0],
    );
    const copies = path.join(cache, 'runner-observability');
    await verifyCopy(path.join(copies, RUNNER_OBSERVABILITY_BUNDLE_HASH));
    assert.deepEqual(
      readdirSync(copies, { recursive: true, encoding: 'utf8' }).filter((file) =>
        file.endsWith('.incoming'),
      ),
      [],
    );
  } finally {
    clearTimeout(hangGuard);
    killAll();
    await Promise.allSettled(exits);
    rmSync(cache, { recursive: true, force: true });
  }
});

test('the local Pi auth check reaches a verdict after the checkout lost its helper', () => {
  const moved = mkdtempSync(path.join(os.tmpdir(), 'pinned-observability-auth-'));
  const previousRoot = process.env.FARMSLOT_ROOT;
  try {
    for (const marker of ['CLAUDE.md', 'scripts/dev.sh', 'services/gateway/package.json']) {
      mkdirSync(path.dirname(path.join(moved, marker)), { recursive: true });
      writeFileSync(path.join(moved, marker), '{}');
    }
    process.env.FARMSLOT_ROOT = moved;
    const auth = buildPiAuthCheckCommand(
      makeVars({ remoteRepo: moved }),
      path.join(moved, 'absent-pi'),
      'anthropic/claude-haiku-4-5',
    );
    const checked = spawnSync('/bin/bash', ['-c', auth], {
      env: { HOME: moved, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` },
      encoding: 'utf8',
    });
    assert.equal(typeof JSON.parse(checked.stdout).status, 'string', checked.stderr);
  } finally {
    if (previousRoot === undefined) delete process.env.FARMSLOT_ROOT;
    else process.env.FARMSLOT_ROOT = previousRoot;
    rmSync(moved, { recursive: true, force: true });
  }
});

test('a local slot on the gateway checkout installs runner hooks from the pinned copy', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'pinned-observability-install-'));
  try {
    const repo = path.join(home, 'repo');
    mkdirSync(repo);
    const install = buildRunnerObservabilityInstallCommand(
      makeVars({ remoteRepo: repo, repo }),
      'pi',
      repo,
      '.agent',
      { supportDir: checkout },
    );
    assert.ok(install.includes(pinnedRunnerObservabilityRoot()));
    execFileSync('/bin/bash', ['-c', install], {
      env: { HOME: home, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` },
      stdio: 'pipe',
    });
    const manifest = JSON.parse(
      readFileSync(
        path.join(runnerRuntimeDir(repo, '.agent'), '.observability/install.json'),
        'utf8',
      ),
    );
    assert.equal(manifest.bundleHash, RUNNER_OBSERVABILITY_BUNDLE_HASH);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
