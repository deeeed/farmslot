import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { resolveBuildAncestry } from './build-ancestry.js';

/** A real repository: base, then `gateway` on main and `side` on a branch from base. */
function history() {
  const repo = mkdtempSync(join(tmpdir(), 'build-ancestry-'));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-C',
        repo,
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'user.name=fixture',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { encoding: 'utf8' },
    ).trim();
  const commit = (file: string) => {
    writeFileSync(join(repo, file), file);
    git('add', file);
    git('commit', '-qm', file);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  const base = commit('base');
  const gateway = commit('gateway');
  git('checkout', '-q', '-b', 'side', base);
  const side = commit('side');
  return { repo, base, gateway, side };
}

test('build ancestry answers behind, ahead, diverged and unknown from real git history', async (t) => {
  const { repo, base, gateway, side } = history();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.equal(await resolveBuildAncestry(base, gateway, repo), 'ancestor');
  assert.equal(await resolveBuildAncestry(gateway, base, repo), 'descendant');
  assert.equal(await resolveBuildAncestry(side, gateway, repo), 'diverged');
  // A node built from a commit this checkout never fetched: the order cannot be told.
  assert.equal(await resolveBuildAncestry('f'.repeat(40), gateway, repo), 'unknown');
});
