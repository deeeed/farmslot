// Shared live harness for blind trial restores: Git runs for real against a temp repo isolated
// by the real blind-git.py; the slot row and run store live in memory, in `fx`.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, mock } from 'node:test';

import type { Run, RunStatus } from '@farmslot/protocol';

import type { SlotVars } from '../core/config.js';
import { makeRun } from '../methods/run/test-fixtures.js';

import type { BlindGitSpec } from './blind-git.js';

const root = mkdtempSync(path.join(tmpdir(), 'blind-leftover-'));
// The fixture-generated adapter includes tmux denial rules, but restore/isolate only run Git.
const fixtureExecFileSync = execFileSync;
const fixtureSpawnSync = spawnSync;
process.env.NODE_TEST_CONTEXT = '1';
process.env.FARMSLOT_HOME = root;
process.env.FARMSLOT_POOL_DIR = path.join(root, 'pool');
process.env.FARMSLOT_RUNS_DIR = path.join(root, 'runs');
process.env.FARMSLOT_TEST_STATUS_FILE = path.join(root, 'status.json');
await import('../runtime/mock-pty.test-support.js');
after(() => rmSync(root, { recursive: true, force: true }));
export const SLOT_ID = 'slot-1';
export const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const execSlot = async (_vars: SlotVars, command: string, _options?: { signal?: AbortSignal }) => {
  const spawn = command.includes('"action":"restore"') ? fixtureSpawnSync : spawnSync;
  const result = spawn('bash', ['-c', command], {
    cwd: fx.repo,
    env: gitEnv,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1 };
};
/** The fixture's mutable world: tests replace fields, the mocks below read them. */
export const fx = {
  repo: '',
  slotRow: {} as Record<string, unknown>,
  runs: new Map<string, Run>(),
  /** Runs a slot command; the default runs it for real in the slot repo. */
  slotExec: execSlot,
  liveAgent: 'absent' as 'present' | 'absent' | 'unknown',
  probedPanes: [] as readonly string[],
};

export function resetFixture(): void {
  fx.liveAgent = 'absent';
  fx.runs = new Map();
  fx.slotExec = execSlot;
  fx.slotRow = { slot_epoch: 5, lifecycle: 'ready', phase: null, current_run_id: null };
}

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
    readSlotRow: async () => fx.slotRow,
    updateSlotStatusIf: async (
      _slotId: string,
      predicate: (row: Record<string, unknown>) => boolean,
      fields: Record<string, unknown>,
    ) => {
      if (!predicate(fx.slotRow)) return false;
      fx.slotRow = { ...fx.slotRow, ...fields };
      return true;
    },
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
    execOnSlot: async (vars: SlotVars, command: string, options?: { signal?: AbortSignal }) =>
      fx.slotExec(vars, command, options),
  },
});
const realRuns = await import('../runs/store.js');
mock.module('../runs/store.js', {
  namedExports: {
    ...realRuns,
    getRun: (id: string) => fx.runs.get(id),
    getRunWithArchived: async (id: string) => fx.runs.get(id),
    getAllRuns: () => [...fx.runs.values()],
    updateRun: (id: string, update: Partial<Run>) => ({ ...fx.runs.get(id)!, ...update }),
    persistRunNow: async () => {},
  },
});
mock.module('../methods/slot/recovery-admission.js', {
  namedExports: {
    ...(await import('../methods/slot/recovery-admission.js')),
    probeSlotLiveAgent: async (_slotId: string, panes: readonly string[] = []) => {
      fx.probedPanes = panes;
      return { live: fx.liveAgent };
    },
  },
});
mock.module('../methods/slot/slot-tracking.js', {
  namedExports: {
    ...(await import('../methods/slot/slot-tracking.js')),
    assertSlotNotOperatorRoot: async () => {},
    reprobeSlotRepoBlocker: async () => ({ readable: true, blocker: null }),
  },
});

const { buildBlindGitCommand } = await import('./blind-git.js');

export function vars(): SlotVars {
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
    repo: fx.repo,
    remoteRepo: fx.repo,
    session: SLOT_ID,
    slotMode: 'dispatch',
    slotEnabled: true,
    sshTarget: 'localhost',
    projectName: 'fixture',
    resourceVars: {},
  };
}
export function git(...args: string[]): string {
  return execFileSync('git', ['-C', fx.repo, ...args], { env: gitEnv, encoding: 'utf8' }).trim();
}
export function config(key: string): string | null {
  const result = spawnSync('git', ['-C', fx.repo, 'config', '--get', key], {
    env: gitEnv,
    encoding: 'utf8',
  });
  return result.status === 0 ? result.stdout.trim() : null;
}
export function commit(message: string): string {
  git('add', '.');
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

/** A slot repo with an origin, isolated for `runId` by the real blind-git.py, with a candidate. */
export function isolatedTrial(label: string, runId: string, status: RunStatus, withModule = false) {
  const dir = path.join(root, label);
  fx.repo = path.join(dir, 'repo');
  const upstream = path.join(dir, 'upstream.git');
  mkdirSync(fx.repo, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', upstream], { env: gitEnv });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'protocol.allow', 'user');
  writeFileSync(path.join(fx.repo, 'value.txt'), 'base\n');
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
    execFileSync('git', ['clone', '-q', module, path.join(fx.repo, 'sdk')], { env: gitEnv });
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', module, 'sdk');
  }
  const baseSha = commit('base');
  writeFileSync(path.join(fx.repo, 'value.txt'), 'reference\n');
  const reference = commit('reference');
  git('remote', 'add', 'origin', upstream);
  git('push', '-q', 'origin', 'main');
  const spec: BlindGitSpec = {
    slotId: SLOT_ID,
    slotEpoch: 3,
    repo: fx.repo,
    capsule: path.join(dir, 'capsule'),
    runId,
    branch: 'eval/trial',
    baseSha,
    referenceCommits: [reference],
  };
  fixtureExecFileSync('bash', ['-c', buildBlindGitCommand('isolate', spec)], { env: gitEnv });
  writeFileSync(path.join(fx.repo, 'value.txt'), 'candidate\n');
  const candidate = commit('candidate');
  assert.equal(config('farmslot.blindRun'), runId);
  assert.equal(config('protocol.allow'), 'never');
  assert.equal(config('remote.origin.url'), null);
  fx.runs.set(runId, {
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

export function assertRestored(upstream: string, candidate: string): void {
  assert.equal(config('farmslot.blindRun'), null);
  assert.equal(config('protocol.allow'), 'user', 'the pre-trial value, not just unset');
  assert.equal(config('remote.origin.url'), upstream);
  assert.equal(config('remote.origin.fetch'), '+refs/heads/*:refs/remotes/origin/*');
  assert.equal(git('rev-parse', 'refs/heads/eval/trial'), candidate, 'candidate kept');
  git('fetch', '-q', 'origin');
}
