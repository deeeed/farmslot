import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SPOTLIGHT_EXCLUDE_FILENAME } from '@farmslot/protocol/node/spotlight-exclude';

import { PROCESS_SCRIPT } from '../../review-workspaces/workspace-node-process.js';

import { ensureDir, ensureSessionArchiveDir, runSessionArchiveDir } from './paths.js';

test('ensureDir and ensureSessionArchiveDir mark macOS state roots with .metadata_never_index', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'farmslot-runs-spotlight-'));
  const runsDir = path.join(root, 'runs');
  const prevRunsDir = process.env.FARMSLOT_RUNS_DIR;
  const prevHome = process.env.FARMSLOT_HOME;
  process.env.FARMSLOT_RUNS_DIR = runsDir;
  process.env.FARMSLOT_HOME = path.join(root, 'home');
  try {
    await ensureDir();
    assert.equal(
      existsSync(path.join(runsDir, SPOTLIGHT_EXCLUDE_FILENAME)),
      process.platform === 'darwin',
    );

    const runArchiveDir = runSessionArchiveDir('run-spotlight-test');
    const sessionArchivesRoot = path.dirname(runArchiveDir);
    await ensureSessionArchiveDir(path.join(runArchiveDir, 'worker', 'session-1'));
    assert.equal(
      existsSync(path.join(sessionArchivesRoot, SPOTLIGHT_EXCLUDE_FILENAME)),
      process.platform === 'darwin',
    );

    // Configured FARMSLOT_RUNS_DIR nested inside a git repository must not create untracked markers.
    const repoRunsDir = path.join(root, 'repo', 'custom-runs');
    mkdirSync(path.join(root, 'repo', '.git'), { recursive: true });
    process.env.FARMSLOT_RUNS_DIR = repoRunsDir;
    await ensureDir();
    assert.equal(existsSync(path.join(repoRunsDir, SPOTLIGHT_EXCLUDE_FILENAME)), false);
  } finally {
    if (prevRunsDir === undefined) delete process.env.FARMSLOT_RUNS_DIR;
    else process.env.FARMSLOT_RUNS_DIR = prevRunsDir;
    if (prevHome === undefined) delete process.env.FARMSLOT_HOME;
    else process.env.FARMSLOT_HOME = prevHome;
    rmSync(root, { recursive: true, force: true });
  }
});

test('review-workspaces workspaceRootDirectory marks non-git roots on macOS and refuses git repos', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'farmslot-rw-spotlight-'));
  const reviewWorkspaces = path.join(root, 'review-workspaces');
  const ownerRoot = path.join(reviewWorkspaces, 'owner-hash');
  const gitCheckout = path.join(root, 'git-checkout');
  mkdirSync(path.join(gitCheckout, '.git'), { recursive: true });
  try {
    execFileSync(
      process.execPath,
      [
        '-e',
        `${PROCESS_SCRIPT}\nworkspaceRootDirectory(process.argv[1]);\nexcludeFromSpotlight(process.argv[2]);`,
        ownerRoot,
        gitCheckout,
      ],
      { stdio: 'pipe' },
    );
    assert.equal(
      existsSync(path.join(ownerRoot, SPOTLIGHT_EXCLUDE_FILENAME)),
      process.platform === 'darwin',
    );
    assert.equal(
      existsSync(path.join(reviewWorkspaces, SPOTLIGHT_EXCLUDE_FILENAME)),
      process.platform === 'darwin',
    );
    assert.equal(existsSync(path.join(gitCheckout, SPOTLIGHT_EXCLUDE_FILENAME)), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
