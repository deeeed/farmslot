import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  excludeDirFromSpotlight,
  SPOTLIGHT_EXCLUDE_FILENAME,
} from '../../src/node/spotlight-exclude.js';

function withTempDir(run: (root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), 'farmslot-spotlight-exclude-'));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('excludeDirFromSpotlight creates empty marker on darwin and is idempotent', () => {
  withTempDir((root) => {
    const stateDir = path.join(root, 'state');
    mkdirSync(stateDir);
    const markerPath = path.join(stateDir, SPOTLIGHT_EXCLUDE_FILENAME);

    assert.equal(excludeDirFromSpotlight(stateDir, { platform: 'darwin' }), true);
    const created = lstatSync(markerPath);
    assert.equal(created.isFile(), true);
    assert.equal(created.isSymbolicLink(), false);
    assert.equal(created.size, 0);

    // Pin an older mtime to prove repeat calls do not rewrite or touch the marker.
    const fixedTime = new Date('2024-01-02T03:04:05.000Z');
    utimesSync(markerPath, fixedTime, fixedTime);
    assert.equal(excludeDirFromSpotlight(stateDir, { platform: 'darwin' }), true);
    assert.equal(lstatSync(markerPath).mtimeMs, fixedTime.getTime());
    assert.equal(lstatSync(markerPath).size, 0);
  });
});

test('excludeDirFromSpotlight is a no-op on non-darwin platforms', () => {
  withTempDir((root) => {
    for (const platform of ['linux', 'win32', 'freebsd'] as const) {
      const dir = path.join(root, platform);
      mkdirSync(dir);
      assert.equal(excludeDirFromSpotlight(dir, { platform }), false);
      assert.equal(existsSync(path.join(dir, SPOTLIGHT_EXCLUDE_FILENAME)), false);
    }
  });
});

test('excludeDirFromSpotlight refuses git repositories, worktrees, and nested subdirectories', () => {
  withTempDir((root) => {
    const repoDir = path.join(root, 'repo');
    const nestedDir = path.join(repoDir, 'packages', 'sub');
    mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    mkdirSync(nestedDir, { recursive: true });
    assert.equal(excludeDirFromSpotlight(repoDir, { platform: 'darwin' }), false);
    assert.equal(existsSync(path.join(repoDir, SPOTLIGHT_EXCLUDE_FILENAME)), false);
    assert.equal(excludeDirFromSpotlight(nestedDir, { platform: 'darwin' }), false);
    assert.equal(existsSync(path.join(nestedDir, SPOTLIGHT_EXCLUDE_FILENAME)), false);

    // Explicitly gitignored nested dirs may opt into allowAncestorGit, while repo root is still refused.
    assert.equal(
      excludeDirFromSpotlight(repoDir, { platform: 'darwin', allowAncestorGit: true }),
      false,
    );
    assert.equal(
      excludeDirFromSpotlight(nestedDir, { platform: 'darwin', allowAncestorGit: true }),
      true,
    );
    assert.equal(existsSync(path.join(nestedDir, SPOTLIGHT_EXCLUDE_FILENAME)), true);

    const worktreeDir = path.join(root, 'worktree');
    const worktreeSub = path.join(worktreeDir, 'scratch');
    mkdirSync(worktreeSub, { recursive: true });
    writeFileSync(path.join(worktreeDir, '.git'), 'gitdir: ../repo/.git/worktrees/wt\n');
    assert.equal(excludeDirFromSpotlight(worktreeDir, { platform: 'darwin' }), false);
    assert.equal(excludeDirFromSpotlight(worktreeSub, { platform: 'darwin' }), false);
    assert.equal(existsSync(path.join(worktreeDir, SPOTLIGHT_EXCLUDE_FILENAME)), false);
    assert.equal(existsSync(path.join(worktreeSub, SPOTLIGHT_EXCLUDE_FILENAME)), false);

    const symlinkGitDir = path.join(root, 'symlink-git');
    mkdirSync(symlinkGitDir);
    symlinkSync(path.join(root, 'nonexistent-git'), path.join(symlinkGitDir, '.git'));
    assert.equal(excludeDirFromSpotlight(symlinkGitDir, { platform: 'darwin' }), false);
    assert.equal(existsSync(path.join(symlinkGitDir, SPOTLIGHT_EXCLUDE_FILENAME)), false);
  });
});

test('excludeDirFromSpotlight never follows symlinks for directory, trailing slash, or marker', () => {
  withTempDir((root) => {
    const realDir = path.join(root, 'real');
    const linkDir = path.join(root, 'link');
    mkdirSync(realDir);
    symlinkSync(realDir, linkDir);

    assert.equal(excludeDirFromSpotlight(linkDir, { platform: 'darwin' }), false);
    assert.equal(excludeDirFromSpotlight(`${linkDir}${path.sep}`, { platform: 'darwin' }), false);
    assert.equal(existsSync(path.join(realDir, SPOTLIGHT_EXCLUDE_FILENAME)), false);

    const markerLinkDir = path.join(root, 'marker-link-dir');
    const outsideTarget = path.join(root, 'outside-target');
    mkdirSync(markerLinkDir);
    symlinkSync(outsideTarget, path.join(markerLinkDir, SPOTLIGHT_EXCLUDE_FILENAME));

    assert.equal(excludeDirFromSpotlight(markerLinkDir, { platform: 'darwin' }), false);
    assert.equal(existsSync(outsideTarget), false);
  });
});

test('excludeDirFromSpotlight is best-effort and never throws on root, missing, non-dir, or read-only paths', () => {
  withTempDir((root) => {
    assert.equal(excludeDirFromSpotlight(path.parse(root).root, { platform: 'darwin' }), false);

    const missingDir = path.join(root, 'does-not-exist');
    assert.equal(excludeDirFromSpotlight(missingDir, { platform: 'darwin' }), false);
    assert.equal(excludeDirFromSpotlight('', { platform: 'darwin' }), false);

    const regularFile = path.join(root, 'plain-file');
    writeFileSync(regularFile, 'hello');
    assert.equal(excludeDirFromSpotlight(regularFile, { platform: 'darwin' }), false);

    const readOnlyDir = path.join(root, 'read-only');
    mkdirSync(readOnlyDir);
    chmodSync(readOnlyDir, 0o555);
    try {
      const excluded = excludeDirFromSpotlight(readOnlyDir, { platform: 'darwin' });
      // Running as root may bypass mode 0555; on normal non-root users this returns false without throwing.
      if (process.getuid?.() !== 0) {
        assert.equal(excluded, false);
        assert.equal(existsSync(path.join(readOnlyDir, SPOTLIGHT_EXCLUDE_FILENAME)), false);
      }
    } finally {
      chmodSync(readOnlyDir, 0o755);
    }
  });
});
