import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  RUNNER_OBSERVABILITY_SOURCE_FILES,
  verifySupportBundle,
} from '../../../../scripts/lib/runner-observability-bundle.mjs';
import { runnerRuntimeDir } from '../../../../scripts/lib/runner-runtime.cjs';
import type { NodeSupportFile } from '../node-support/files.js';

import { pinSupportFiles, withPinnedSupportFiles } from './pinned-runner-observability.js';
import {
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

test('the pinned copy holds the start-time bytes and modes, and a tampered copy is rewritten', async () => {
  const cache = mkdtempSync(path.join(os.tmpdir(), 'pinned-observability-'));
  try {
    const root = pinSupportFiles(
      RUNNER_OBSERVABILITY_BUNDLE_HASH,
      PINNED_RUNNER_OBSERVABILITY_FILES,
      cache,
    );
    assert.equal(root, path.join(cache, 'runner-observability', RUNNER_OBSERVABILITY_BUNDLE_HASH));
    // The same check the installer command runs before it imports anything.
    await verifySupportBundle(
      root,
      RUNNER_OBSERVABILITY_BUNDLE_HASH,
      RUNNER_OBSERVABILITY_SOURCE_FILES,
    );
    const installer = path.join(root, 'scripts/install-runner-observability.mjs');
    writeFileSync(installer, 'tampered');
    chmodSync(installer, 0o600);
    pinSupportFiles(RUNNER_OBSERVABILITY_BUNDLE_HASH, PINNED_RUNNER_OBSERVABILITY_FILES, cache);
    await verifySupportBundle(
      root,
      RUNNER_OBSERVABILITY_BUNDLE_HASH,
      RUNNER_OBSERVABILITY_SOURCE_FILES,
    );
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});

test('a node bundle ships the pinned runner support whatever the checkout holds now', () => {
  const file = (relativePath: string, text: string): NodeSupportFile => ({
    relativePath,
    contentBase64: Buffer.from(text).toString('base64'),
    sha256: 'stale',
    mode: 0o644,
    size: text.length,
  });
  const pinned = [
    {
      relativePath: 'scripts/a.mjs',
      contentBase64: Buffer.from('a@start').toString('base64'),
      mode: 0o644,
    },
    {
      relativePath: 'scripts/b.mjs',
      contentBase64: Buffer.from('b@start').toString('base64'),
      mode: 0o755,
    },
  ];
  // The checkout moved: a.mjs changed, b.mjs was deleted; hooks.sh is not runner support.
  const shipped = withPinnedSupportFiles(
    [file('scripts/a.mjs', 'a@moved'), file('scripts/hooks.sh', 'hooks')],
    pinned,
  );
  assert.deepEqual(
    shipped.map((entry) => [
      entry.relativePath,
      Buffer.from(entry.contentBase64, 'base64').toString(),
      entry.mode,
      entry.size,
    ]),
    [
      ['scripts/a.mjs', 'a@start', 0o644, 7],
      ['scripts/hooks.sh', 'hooks', 0o644, 5],
      ['scripts/b.mjs', 'b@start', 0o755, 7],
    ],
  );
  assert.match(shipped[0].sha256, /^[a-f0-9]{64}$/);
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
