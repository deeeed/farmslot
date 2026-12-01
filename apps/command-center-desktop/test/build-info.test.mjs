import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stageRuntimeDeps } from '../scripts/stage-deps.mjs';
import { collectBuildInfo, writeBuildInfo } from '../scripts/write-build-info.mjs';
import { formatBuildLabel, readBuildInfo } from '../src/build-info.mjs';

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('writeBuildInfo and readBuildInfo round-trip metadata, only stamp arch when explicit, and format labels', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-build-info-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'ui-dist'), { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '0.4.2' }));

  const written = writeBuildInfo(dir);
  assert.equal(written.version, '0.4.2');
  assert.equal('arch' in written, false);
  assert.ok(Number.isFinite(Date.parse(written.builtAt)));

  const withArch = collectBuildInfo(dir, new Date('2026-12-01T00:00:00Z'), 'arm64');
  assert.equal(withArch.arch, 'arm64');

  const loaded = readBuildInfo(dir, '0.0.0');
  assert.equal(loaded.version, '0.4.2');
  assert.equal(loaded.builtAt, written.builtAt);
  assert.equal(loaded.arch, null);
  assert.equal(
    formatBuildLabel({
      version: '0.4.2',
      commitSha: 'abcdef1234567890abcdef1234567890abcdef12',
      dirty: true,
    }),
    'v0.4.2 (abcdef1-dirty)',
  );

  // Missing build-info falls back cleanly
  const fallback = readBuildInfo(join(dir, 'missing'), '0.9.9');
  assert.equal(fallback.version, '0.9.9');
  assert.equal(fallback.commitSha, 'unknown');
});

test('stageRuntimeDeps stages only desktop production dependencies and ignores unrelated broken symlinks', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'farmslot-stage-deps-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Create a synthetic broken symlink in a sibling workspace path to simulate apps/companion/ios/Pods
  const brokenPodsDir = join(dir, 'apps', 'companion', 'ios', 'Pods');
  await mkdir(brokenPodsDir, { recursive: true });
  await symlink(join(dir, 'nonexistent-target.h'), join(brokenPodsDir, 'BrokenHeader.h'));

  const result = stageRuntimeDeps(desktopDir);
  t.after(() => rm(result.stagingRoot, { recursive: true, force: true }));

  assert.ok(result.packages.includes('@farmslot/protocol'));
  assert.equal(existsSync(join(result.stagingRoot, '@farmslot', 'protocol', 'package.json')), true);
  assert.equal(
    existsSync(join(result.stagingRoot, '@farmslot', 'protocol', 'dist', 'index.js')),
    true,
  );
  // Must not include devDependencies like electron or unrelated workspace packages
  assert.equal(result.packages.includes('electron'), false);
  assert.equal(result.packages.includes('electron-builder'), false);
});
