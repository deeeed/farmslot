// A blind trial's capsule removes origin, sets protocol.allow=never and marks the slot repo
// with farmslot.blindRun. Git runs for real against a temp repo isolated by the real
// blind-git.py; the slot row and run store live in memory.
// Run from services/gateway: TSX_TSCONFIG_PATH=tsconfig.json node --import tsx --experimental-test-module-mocks --test src/evals/blind-trial-leftover.live.ts
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { AgentContext, Run, RunStatus } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import { makeRun } from '../methods/run/test-fixtures.js';

import type { BlindGitSpec } from './blind-git.js';

const root = mkdtempSync(path.join(tmpdir(), 'blind-leftover-'));
after(() => rmSync(root, { recursive: true, force: true }));
const SLOT_ID = 'slot-1';
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
let repo = '';
let slotRow: Record<string, unknown> = {};
let runs = new Map<string, Run>();

const realConfig = await import('../core/config.js');
mock.module('../core/config.js', {
  namedExports: {
    ...realConfig,
    loadSlotVars: async () => vars(),
    loadProjectVars: async () => ({ projectJson: {} }),
  },
});
const realState = await import('../core/state.js');
mock.module('../core/state.js', {
  namedExports: {
    ...realState,
    readSlotRow: async () => slotRow,
    ownsRunSlotCleanup: (row: Record<string, unknown>, id: string) =>
      row.current_run_id === id || row.cleanup_run_id === id,
  },
});
const realExec = await import('../core/exec.js');
mock.module('../core/exec.js', {
  namedExports: {
    ...realExec,
    isLocal: () => true,
    execLocal: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    execOnSlot: async (vars: SlotVars, command: string) => slotExec(vars, command),
  },
});
let slotExec = async (_vars: SlotVars, command: string) => {
  const result = spawnSync('bash', ['-c', command], {
    cwd: repo,
    env: gitEnv,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 };
};
const realRuns = await import('../runs/store.js');
mock.module('../runs/store.js', {
  namedExports: {
    ...realRuns,
    getRun: (id: string) => runs.get(id),
    getRunWithArchived: async (id: string) => runs.get(id),
    updateRun: (id: string, update: Partial<Run>) => ({ ...runs.get(id)!, ...update }),
    persistRunNow: async () => {},
  },
});
let liveAgent: 'present' | 'absent' | 'unknown' = 'absent';
let probedPanes: readonly string[] = [];
mock.module('../methods/slot/recovery-admission.js', {
  namedExports: {
    probeSlotLiveAgent: async (_slotId: string, panes: readonly string[] = []) => {
      probedPanes = panes;
      return { live: liveAgent };
    },
  },
});
mock.module('../methods/slot/slot-tracking.js', {
  namedExports: { reprobeSlotRepoBlocker: async () => ({ readable: true, blocker: null }) },
});

const { buildBlindGitCommand } = await import('./blind-git.js');
const { restoreFinishedBlindTrialGit } = await import('./blind-trial.js');
const {
  readSlotBlindTrialMarker,
  restoreLeftoverBlindTrialGit,
  restoreLeftoverBlindTrialGitBeforeReset,
} = await import('./blind-trial-leftover.js');

function vars(): SlotVars {
  return {
    slotId: SLOT_ID,
    machine: 'local',
    platform: 'cli',
    host: 'localhost',
    sshUser: 'fixture',
    osType: 'macos',
    claudePath: '',
    codexPath: '',
    opencodePath: '',
    cursorPath: '',
    grokPath: '',
    dispatchCmd: '',
    recycleCmd: '',
    repo,
    remoteRepo: repo,
    session: SLOT_ID,
    slotMode: 'dispatch',
    slotEnabled: true,
    sshTarget: 'localhost',
    projectName: 'fixture',
    resourceVars: {},
  };
}
function git(...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { env: gitEnv, encoding: 'utf8' }).trim();
}
function config(key: string): string | null {
  const result = spawnSync('git', ['-C', repo, 'config', '--get', key], {
    env: gitEnv,
    encoding: 'utf8',
  });
  return result.status === 0 ? result.stdout.trim() : null;
}
function commit(message: string): string {
  git('add', '.');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

/** A slot repo with an origin, isolated for `runId` by the real blind-git.py, with a candidate. */
function isolatedTrial(label: string, runId: string, status: RunStatus, withModule = false) {
  const dir = path.join(root, label);
  repo = path.join(dir, 'repo');
  const upstream = path.join(dir, 'upstream.git');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', upstream], { env: gitEnv });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'protocol.allow', 'user');
  writeFileSync(path.join(repo, 'value.txt'), 'base\n');
  if (withModule) {
    const module = path.join(dir, 'module');
    mkdirSync(module);
    execFileSync('git', ['-C', module, 'init', '-q', '-b', 'main'], { env: gitEnv });
    writeFileSync(path.join(module, 'value.txt'), 'module\n');
    execFileSync('git', ['-C', module, 'add', '.'], { env: gitEnv });
    execFileSync(
      'git',
      [
        '-C',
        module,
        '-c',
        'user.name=F',
        '-c',
        'user.email=f@example.invalid',
        'commit',
        '-qm',
        'module',
      ],
      { env: gitEnv },
    );
    // An embedded module Git directory: isolation moves it aside and restore moves it back.
    execFileSync('git', ['clone', '-q', module, path.join(repo, 'sdk')], { env: gitEnv });
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', module, 'sdk');
  }
  const baseSha = commit('base');
  writeFileSync(path.join(repo, 'value.txt'), 'reference\n');
  const reference = commit('reference');
  git('remote', 'add', 'origin', upstream);
  git('push', '-q', 'origin', 'main');
  const spec: BlindGitSpec = {
    slotId: SLOT_ID,
    slotEpoch: 3,
    repo,
    capsule: path.join(dir, 'capsule'),
    runId,
    branch: 'eval/trial',
    baseSha,
    referenceCommits: [reference],
  };
  execFileSync('bash', ['-c', buildBlindGitCommand('isolate', spec)], { env: gitEnv });
  writeFileSync(path.join(repo, 'value.txt'), 'candidate\n');
  const candidate = commit('candidate');
  assert.equal(config('farmslot.blindRun'), runId);
  assert.equal(config('protocol.allow'), 'never');
  assert.equal(config('remote.origin.url'), null);
  runs.set(runId, {
    ...makeRun({ id: runId, status, slotId: SLOT_ID, branch: spec.branch }),
    engineState: {
      evalExperiment: {
        experimentId: 'experiment',
        experimentKey: 'key',
        experimentManifestPath: path.join(dir, 'experiment.json'),
        packagePath: path.join(dir, 'candidate.json'),
        candidateStrategyFingerprint: 'fingerprint',
        trialId: runId,
        blind: {
          version: 1,
          baseSha,
          problemDigest: 'problem',
          referenceCommits: [reference],
          referencePatchId: 'reference',
          forbiddenInputs: [],
          isolation: {
            slotId: SLOT_ID,
            slotEpoch: 3,
            capsulePath: spec.capsule,
            verifiedAt: '2026-12-01T00:00:00.000Z',
          },
        },
      },
    },
  });
  return { upstream, candidate, spec };
}

function assertRestored(upstream: string, candidate: string): void {
  assert.equal(config('farmslot.blindRun'), null);
  assert.equal(config('protocol.allow'), 'user', 'the pre-trial value, not just unset');
  assert.equal(config('remote.origin.url'), upstream);
  assert.equal(config('remote.origin.fetch'), '+refs/heads/*:refs/remotes/origin/*');
  assert.equal(git('rev-parse', 'refs/heads/eval/trial'), candidate, 'candidate kept');
  git('fetch', '-q', 'origin');
}

beforeEach(() => {
  liveAgent = 'absent';
  runs = new Map();
  slotRow = { slot_epoch: 5, lifecycle: 'ready', phase: null, current_run_id: null };
});

test('a cancelled trial restores origin, protocol.allow and staged work, and clears its marker', async () => {
  const { upstream, candidate } = isolatedTrial('cancel', 'trial-cancel', 'cancelled');
  // A blob staged and then edited again lives only in the store the restore deletes.
  writeFileSync(path.join(repo, 'value.txt'), 'staged\n');
  git('add', 'value.txt');
  const staged = git('rev-parse', ':value.txt');
  writeFileSync(path.join(repo, 'value.txt'), 'edited after staging\n');
  slotRow = { ...slotRow, lifecycle: 'busy', phase: 'releasing', current_run_id: 'trial-cancel' };
  assert.equal(await restoreFinishedBlindTrialGit(runs.get('trial-cancel')!), null);
  assertRestored(upstream, candidate);
  assert.equal(git('rev-parse', ':value.txt'), staged, 'the index still stages it');
  assert.equal(git('cat-file', 'blob', staged), 'staged');
  // Idempotent: a second terminal cleanup is a no-op on the restored journal.
  assert.equal(await restoreFinishedBlindTrialGit(runs.get('trial-cancel')!), null);
  assertRestored(upstream, candidate);
});

test('a live agent process keeps an ended trial isolated', async () => {
  isolatedTrial('live', 'trial-live', 'cancelled');
  const run = runs.get('trial-live')!;
  const worker: AgentContext = {
    id: 'worker',
    role: 'dev',
    label: 'Worker',
    status: 'complete',
    slotId: SLOT_ID,
    runId: run.id,
    target: { session: 'renamed', window: 'dev', paneId: '%9', target: 'renamed:dev' },
  };
  runs.set(run.id, { ...run, agentContexts: [worker] });
  for (const state of ['present', 'unknown'] as const) {
    liveAgent = state;
    await assert.rejects(
      restoreLeftoverBlindTrialGit(vars(), async () => {}),
      /until its agent process is confirmed stopped/,
    );
    assert.equal(config('farmslot.blindRun'), 'trial-live');
    assert.deepEqual(probedPanes, ['%9'], 'the recorded pane is probed whatever its session');
  }
});

test('recovery heals a leftover marker of an ended trial on a free slot', async () => {
  const { upstream, candidate } = isolatedTrial('leftover', 'trial-ended', 'cancelled');
  let fenceChecks = 0;
  const fence = async () => {
    fenceChecks++;
  };
  assert.equal(await restoreLeftoverBlindTrialGit(vars(), fence), 'trial-ended');
  assert.ok(fenceChecks > 0, 'the restore ran under the caller fence');
  assertRestored(upstream, candidate);
  assert.equal(await restoreLeftoverBlindTrialGit(vars(), fence), null, 'nothing left');
});

test('an active trial is never touched, and its marker is no clean slot', async () => {
  isolatedTrial('active', 'trial-active', 'monitoring');
  await assert.rejects(
    restoreLeftoverBlindTrialGit(vars(), async () => {
      throw new Error('must not restore');
    }),
    /isolated for blind trial trial-active, which has not ended \(monitoring\)/,
  );
  assert.equal(config('farmslot.blindRun'), 'trial-active');
  assert.equal(config('protocol.allow'), 'never');
  assert.equal(config('remote.origin.url'), null);
});

test('a marker without a run record is refused, not guessed', async () => {
  isolatedTrial('orphan', 'trial-orphan', 'cancelled');
  runs.clear();
  await assert.rejects(
    restoreLeftoverBlindTrialGit(vars(), async () => {}),
    /isolated for blind trial trial-orphan, which has no restorable run record/,
  );
  assert.equal(config('farmslot.blindRun'), 'trial-orphan');
});

test("a done trial's terminal cleanup restores its Git like a cancel", async () => {
  const { upstream, candidate } = isolatedTrial('done', 'trial-done', 'done');
  slotRow = { ...slotRow, lifecycle: 'busy', phase: 'working', current_run_id: 'trial-done' };
  assert.equal(await restoreFinishedBlindTrialGit(runs.get('trial-done')!), null);
  assertRestored(upstream, candidate);
});

test("a reset that skipped a done trial's release restores its Git first", async () => {
  const { upstream, candidate } = isolatedTrial('reset', 'trial-reset', 'done');
  slotRow = { ...slotRow, lifecycle: 'busy', phase: 'working', current_run_id: 'trial-reset' };
  const owned = (row: Readonly<Record<string, unknown>>) => row.current_run_id === 'trial-reset';
  assert.equal(
    await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, ['trial-reset']),
    true,
  );
  assertRestored(upstream, candidate);
  // A slot whose owner changed is refused, and a run-less marker is never guessed.
  isolatedTrial('reset-moved', 'trial-moved', 'done');
  slotRow = { ...slotRow, current_run_id: 'successor' };
  assert.equal(
    await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, ['trial-reset']),
    false,
  );
  assert.equal(config('farmslot.blindRun'), 'trial-moved');
  runs.clear();
  assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, () => true, []), false);
  assert.equal(config('farmslot.blindRun'), 'trial-moved');
});

test("a blocked worker's reset restores its trial Git only when the reset releases it", async () => {
  const { upstream, candidate } = isolatedTrial('blocked', 'trial-blocked', 'blocked');
  slotRow = { ...slotRow, lifecycle: 'busy', phase: 'releasing', current_run_id: 'trial-blocked' };
  const owned = (row: Readonly<Record<string, unknown>>) => row.current_run_id === 'trial-blocked';
  // Not ended and not released by this caller: the slot stays out of dispatch.
  assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, []), false);
  assert.equal(config('farmslot.blindRun'), 'trial-blocked');
  assert.equal(
    await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, ['trial-blocked']),
    true,
  );
  assertRestored(upstream, candidate);
});

/** Run the real restore of `spec` and stop it right after the rename of `stopAfter`. */
function interruptRestoreAfterRename(spec: BlindGitSpec, stopAfter: string): void {
  const interrupted = spawnSync(
    'python3',
    [
      '-c',
      `
import json, runpy, sys
from pathlib import Path
module = runpy.run_path(sys.argv[1], run_name='fixture')
rename = Path.rename
def interrupt(source, target):
    result = rename(source, target)
    if source.name == sys.argv[3]:
        raise RuntimeError('fixture interrupted restore')
    return result
Path.rename = interrupt
module['restore'](json.loads(sys.argv[2]))
`,
      fileURLToPath(new URL('./blind-git.py', import.meta.url)),
      JSON.stringify(spec),
      stopAfter,
    ],
    { env: gitEnv, encoding: 'utf8' },
  );
  assert.match(interrupted.stderr, /fixture interrupted restore/);
}

test('a restore stopped between its two Git renames still names the trial', async () => {
  const { upstream, candidate, spec } = isolatedTrial('gap', 'trial-gap', 'done', true);
  // The trial's Git has moved away and the original has not returned: no Git directory at all.
  interruptRestoreAfterRename(spec, '.git');
  assert.equal(spawnSync('test', ['-e', path.join(repo, '.git')]).status, 1, 'no .git in place');
  assert.equal(await readSlotBlindTrialMarker(SLOT_ID), 'trial-gap');
  slotRow = { ...slotRow, lifecycle: 'held', phase: 'occupied', current_run_id: 'trial-gap' };
  const owned = (row: Readonly<Record<string, unknown>>) => row.current_run_id === 'trial-gap';
  // A runless hold reclaim gates its ready write on this: with no record it stays held.
  const record = runs.get('trial-gap');
  assert.ok(record);
  runs.delete('trial-gap');
  assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, ['trial-gap']), false);
  runs.set('trial-gap', record);
  assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, []), true);
  assertRestored(upstream, candidate);
  assert.equal(await readSlotBlindTrialMarker(SLOT_ID), null, 'the finished restore clears it');
  assert.equal(git('status', '--porcelain'), '', 'no marker file left in the checkout');
});

test('an unconfirmed node outcome is a refusal only for callers that do not ask to see it', async () => {
  const { NodeExecUnconfirmedError } = await import('../fleet/node-rpc.js');
  isolatedTrial('unconfirmed', 'trial-unconfirmed', 'done');
  slotRow = { ...slotRow, current_run_id: 'trial-unconfirmed' };
  const exec = slotExec;
  slotExec = async () => {
    throw new NodeExecUnconfirmedError('node', 'restore', 'disconnected');
  };
  try {
    const owned = () => true;
    assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, []), false);
    await assert.rejects(
      restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, [], { rethrowUnconfirmed: true }),
      NodeExecUnconfirmedError,
    );
  } finally {
    slotExec = exec;
  }
});

test('a restore stopped after the Git swap finishes submodule links before the reset', async () => {
  const { upstream, candidate, spec } = isolatedTrial('swap', 'trial-swap', 'done', true);
  // Stop the moment the original Git returns: the config marker left with the trial's Git,
  // with the submodules already relinked, the trial's store retained and the journal unfinished.
  interruptRestoreAfterRename(spec, 'original.entry');
  // Recovery inspects the checkout before it replays the restore: that must still work.
  assert.equal(
    spawnSync('git', ['-C', repo, 'status', '--porcelain'], { env: gitEnv }).status,
    0,
    'the checkout is inspectable before the replay',
  );
  assert.equal(config('farmslot.blindRun'), null, 'the config marker left with the trial Git');
  assert.equal(
    await readSlotBlindTrialMarker(SLOT_ID),
    'trial-swap',
    'the restore marker names it',
  );
  const moduleGitDir = () =>
    spawnSync('git', ['-C', path.join(repo, 'sdk'), 'rev-parse', '--absolute-git-dir'], {
      env: gitEnv,
      encoding: 'utf8',
    }).stdout.trim();
  const restoredModule = path.join(realpathSync(repo), 'sdk/.git');
  assert.equal(moduleGitDir(), restoredModule, 'submodules relink before the swap');
  const retained = path.join(spec.capsule, 'candidate.git');
  slotRow = { ...slotRow, lifecycle: 'busy', phase: 'working', current_run_id: 'trial-swap' };
  const owned = (row: Readonly<Record<string, unknown>>) => row.current_run_id === 'trial-swap';
  // A runless hold reclaim has no record to replay from: the slot stays held, not ready.
  const record = runs.get('trial-swap');
  assert.ok(record);
  runs.delete('trial-swap');
  assert.equal(
    await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, ['trial-swap']),
    false,
  );
  assert.ok(existsSync(retained), 'nothing replayed without the record');
  runs.set('trial-swap', record);
  // The marker, not a caller's released list, names the replay.
  assert.equal(await restoreLeftoverBlindTrialGitBeforeReset(SLOT_ID, owned, []), true);
  assertRestored(upstream, candidate);
  assert.equal(await readSlotBlindTrialMarker(SLOT_ID), null, 'the finished restore clears it');
  assert.equal(moduleGitDir(), restoredModule, 'submodule Git relinked');
  assert.equal(existsSync(retained), false, 'the replay finished the journal');
});
