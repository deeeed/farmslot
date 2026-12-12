import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import type { SlotVars } from '../../core/config.js';
import { claimSlotStatusIf } from '../../core/state.js';

import { resetSlotRepoToIdle } from './slot-tracking.js';

export async function reset(...args: Parameters<typeof resetSlotRepoToIdle>) {
  await claimSlotStatusIf(args[0].slotId, () => true, {
    lifecycle: 'ready',
    phase: 'idle',
    agent: 'idle',
  });
  return resetSlotRepoToIdle(...args);
}

export function git(cwd: string, ...args: string[]) {
  const result = spawnSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd,
      encoding: 'utf8',
    },
  );
  assert.equal(
    result.status,
    0,
    `git ${args.join(' ')} failed\nstdout=${result.stdout}\nstderr=${result.stderr}`,
  );
  return result.stdout.trim();
}

export function slotVars(remoteRepo: string, session: string): SlotVars {
  return {
    machine: 'fixture',
    platform: process.platform,
    host: 'localhost',
    sshUser: 'fixture',
    osType: process.platform,
    claudePath: '',
    codexPath: '',
    opencodePath: '',
    cursorPath: '',
    grokPath: '',
    dispatchCmd: '',
    recycleCmd: '',
    repo: remoteRepo,
    remoteRepo,
    slotMode: 'dispatch',
    slotEnabled: true,
    sshTarget: 'localhost',
    projectName: 'fixture',
    slotId: `fixture-${session}`,
    session,
    resourceVars: {},
  };
}

export function initPrimaryRepo(primary: string, bareRemote: string) {
  mkdirSync(primary, { recursive: true });
  mkdirSync(bareRemote, { recursive: true });
  git(primary, 'init', '-q');
  git(primary, 'config', 'user.email', 'test@example.com');
  git(primary, 'config', 'user.name', 'Test');
  writeFileSync(path.join(primary, 'README.md'), 'base\n');
  git(primary, 'add', 'README.md');
  git(primary, 'commit', '-qm', 'init');
  git(primary, 'branch', '-M', 'main');
  git(bareRemote, 'init', '--bare', '-q');
  git(primary, 'remote', 'add', 'origin', bareRemote);
  git(primary, 'push', '-u', 'origin', 'main');
}
