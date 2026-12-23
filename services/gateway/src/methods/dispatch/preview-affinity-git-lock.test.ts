import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import type { SlotStatus } from '@farmslot/protocol';

import { privatePool } from '../../core/private-pool.test-support.js';

import { collectBranchAffinityNudgeCandidates } from './preview.js';

const repo = mkdtempSync(path.join(os.tmpdir(), 'preview-affinity-git-lock-'));
after(() => rmSync(repo, { recursive: true, force: true }));
writeFileSync(
  path.join(privatePool, 'fixture.json'),
  JSON.stringify({
    machine: 'fixture',
    host: 'localhost',
    os: process.platform === 'darwin' ? 'macos' : 'linux',
    ssh_user: os.userInfo().username,
    slots: [{ id: 'fixture-1', project: 'fixture-farm', repo, session: 'fixture-1' }],
  }),
);

test('branch-affinity candidates read git status without rewriting the slot index', async () => {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'fix/task-1');
  writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git('add', '.');
  git('-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'seed');
  writeFileSync(path.join(repo, 'new.txt'), 'untracked\n');
  // Stat-dirty with identical bytes: a plain `git status` refreshes the index here.
  utimesSync(path.join(repo, 'a.txt'), new Date(0), new Date(0));
  const index = path.join(repo, '.git/index');
  const before = readFileSync(index);

  const slot: SlotStatus = {
    slot: 'fixture-1',
    project: 'fixture-farm',
    machine: 'fixture',
    platform: 'none',
    health: { ssh: 'LOCAL', device: '-', devserver: '-', cdp: '-', fixtures: '-' },
    enabled: true,
    dispatchable: true,
    lifecycle: 'ready',
    agent: 'working',
    branch: 'fix/task-1',
    phase: null,
    warm: true,
    taskId: null,
    taskFile: null,
    dispatchedAt: null,
    completedAt: null,
    runner: null,
    model: null,
    deviceName: null,
    taskPhase: null,
    taskStepProgress: null,
  };
  const [candidate] = await collectBranchAffinityNudgeCandidates([slot], 'fixture-farm', 'TASK-1');

  assert.deepEqual(candidate?.uncommittedFiles, ['new.txt'], 'the probe really ran');
  assert.deepEqual(readFileSync(index), before);
});
